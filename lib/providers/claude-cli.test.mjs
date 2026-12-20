import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { childEnv, createClaudeCli, renderPrompt } from './claude-cli.mjs';
import { collect } from './base.mjs';

/** A fake `claude` executable: records what it got and answers like the real CLI. */
function fakeCli(mode) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fake-claude-'));
  const log = path.join(dir, 'log.json');
  const bin = path.join(dir, 'claude');
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stdin, cwd: process.cwd(), env: Object.keys(process.env) }));
const mode = ${JSON.stringify(mode)};
const result = { type: 'result', subtype: 'success', is_error: false, result: 'hello', session_id: 'sess-1', total_cost_usd: 0.002, stop_reason: 'end_turn',
  usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 7 }, modelUsage: { 'claude-x': { contextWindow: 200000 } } };
if (mode === 'schema') { result.structured_output = { sum: 5 }; result.result = '{"sum":5}'; }
if (mode === 'limit') { Object.assign(result, { is_error: true, subtype: 'error', api_error_status: 429, result: 'usage limit reached' }); }
if (mode === 'hang') { setTimeout(() => {}, 60000); return; }
if (mode === 'stream') {
  for (const t of ['hel', 'lo']) console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } }));
  console.log(JSON.stringify(result));
} else console.log(JSON.stringify(result));
`);
  chmodSync(bin, 0o755);
  return { bin, read: () => JSON.parse(readFileSync(log, 'utf8')) };
}
const cfg = (bin) => ({ type: 'claude-cli', billing: 'subscription', data: 'external', command: bin, models: [{ id: 'inherit', tier: 'strong' }, { id: 'haiku', tier: 'fast' }] });
const env = { PATH: process.env.PATH, HOME: process.env.HOME, ANTHROPIC_API_KEY: 'sk-ant-billed-xxxxxxxxxxxxxxxx', OPENAI_API_KEY: 'k', HARNESS_AUTONOMOUS: '1', KEEP: '1' };

test('runs as a pure model: no tools, no MCP, own system prompt, empty dir, prompt on stdin, billed keys removed', async () => {
  const f = fakeCli('text');
  const base = mkdtempSync(path.join(tmpdir(), 'wd-'));
  const p = createClaudeCli('claude', cfg(f.bin), { env: { ...env, AWS_SECRET_ACCESS_KEY: 'a', CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_BASE_URL: 'https://proxy.local' }, workDir: base });
  const r = await p.generate({ model: 'haiku', system: 'SYS', messages: [{ role: 'user', content: 'hi' }] });
  const got = f.read();
  assert.deepEqual(got.args.slice(0, 9), ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--setting-sources', 'user', '--system-prompt']);
  assert.match(got.cwd, /\/nordbrise-cli-[^/]+$/, 'a fresh directory per call');
  assert.equal(path.dirname(got.cwd), realpathSync(base));
  assert.equal(existsSync(got.cwd), false, 'removed after the call');
  for (const k of ['AWS_SECRET_ACCESS_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'ANTHROPIC_AUTH_TOKEN']) assert.ok(!got.env.includes(k), `${k} must not reach the CLI`);
  assert.ok(got.env.includes('ANTHROPIC_BASE_URL'), 'hosted environments route the subscription through it');
  assert.ok(got.args.includes('SYS') && got.args.includes('--no-session-persistence'), 'no schema: the system prompt as given');
  assert.deepEqual(got.args.slice(got.args.indexOf('--model'), got.args.indexOf('--model') + 2), ['--model', 'haiku']);
  assert.equal(got.stdin, 'hi');
  assert.ok(!got.env.includes('ANTHROPIC_API_KEY'), 'the subscription CLI must never fall back to billed API usage');
  assert.ok(!got.env.includes('OPENAI_API_KEY') && !got.env.includes('HARNESS_AUTONOMOUS') && got.env.includes('KEEP'));
  assert.equal(r.text, 'hello');
  assert.deepEqual(r.usage, { inputTokens: 153, outputTokens: 7, costUsd: 0.002, costBasis: 'list-price-equivalent' });
  assert.equal(r.session, 'sess-1');
  assert.equal(p.capabilities('haiku').contextWindow, 200000);
  assert.equal(p.capabilities().tools, 'none');
});

test('inherit omits --model; schema goes to --json-schema; a session resumes and sends only new messages', async () => {
  const f = fakeCli('schema');
  const p = createClaudeCli('claude', cfg(f.bin), { env });
  const r = await p.generate({ model: 'inherit', messages: [{ role: 'user', content: 'task' }, { role: 'assistant', content: '{"action":"tool"}' }, { role: 'user', content: 'Tool result (x):\nok' }],
    schema: { type: 'object' }, session: 'sess-1' });
  const got = f.read();
  assert.ok(!got.args.includes('--model'));
  assert.equal(got.args[got.args.indexOf('--json-schema') + 1], '{"type":"object"}');
  assert.match(got.args[got.args.indexOf('--system-prompt') + 1], /exactly one callable tool: StructuredOutput/, 'with a schema the model learns where actions go');
  assert.equal(got.args[got.args.indexOf('--resume') + 1], 'sess-1');
  assert.equal(got.stdin, 'Tool result (x):\nok');
  assert.deepEqual(r.json, { sum: 5 });
});

test('errors: usage limit → rate_limit, missing binary → unavailable, hang → timeout, abort → cancelled', async () => {
  await assert.rejects(createClaudeCli('claude', cfg(fakeCli('limit').bin), { env }).generate({ messages: [{ role: 'user', content: 'x' }] }), { kind: 'rate_limit' });
  await assert.rejects(createClaudeCli('claude', cfg('/nonexistent/claude'), { env }).generate({ messages: [{ role: 'user', content: 'x' }] }), { kind: 'unavailable' });
  const hang = createClaudeCli('claude', cfg(fakeCli('hang').bin), { env });
  await assert.rejects(hang.generate({ messages: [{ role: 'user', content: 'x' }], timeoutMs: 300 }), { kind: 'timeout' });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(hang.generate({ messages: [{ role: 'user', content: 'x' }], signal: ac.signal }), { kind: 'cancelled' });
});

test('streams text deltas from stream-json and ends with the result', async () => {
  const p = createClaudeCli('claude', cfg(fakeCli('stream').bin), { env });
  const texts = [];
  for await (const ev of p.stream({ messages: [{ role: 'user', content: 'x' }] })) if (ev.type === 'text') texts.push(ev.text);
  assert.deepEqual(texts, ['hel', 'lo']);
  assert.equal((await collect(p.stream({ messages: [{ role: 'user', content: 'x' }] }))).text, 'hello');
});

test('listModels checks the CLI starts and returns the configured aliases', async () => {
  assert.deepEqual((await createClaudeCli('claude', cfg(fakeCli('text').bin), { env }).listModels()).map((m) => m.id), ['inherit', 'haiku']);
  await assert.rejects(createClaudeCli('claude', cfg('/nonexistent/claude'), { env }).listModels(), { kind: 'unavailable' });
});

test('renderPrompt and childEnv', () => {
  assert.match(renderPrompt([{ role: 'user', content: 'a' }, { role: 'tool', name: 't', toolCallId: '1', content: 'r' }], false), /User:\na\n\nTool result \(t, 1\):\nr/);
  assert.deepEqual(childEnv({ A: '1', DEEPSEEK_API_KEY: 'x', MY_KEY: 'y' }, ['MY_KEY']), { A: '1' });
});
