import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { main, parseArgs } from './agent-run.mjs';
import { tempProject } from '../lib/testing/fixtures.mjs';

/** A scripted model: reads a file, tries to edit CLAUDE.md, then reports. */
const scripted = (calls) => (name) => ({
  name, type: 'claude-cli', billing: 'subscription', data: 'external',
  capabilities: () => ({ text: true, streaming: false, tools: 'native', structuredOutput: 'schema', sessions: false, usage: true, cancellation: true }),
  async generate(req) {
    calls.push(req);
    const base = { text: '', toolCalls: [], stopReason: 'end', usage: { inputTokens: 5, outputTokens: 2, costUsd: null, costBasis: null }, model: req.model, durationMs: 1 };
    const n = req.messages.filter((m) => m.role === 'tool').length;
    if (n === 0) return { ...base, toolCalls: [{ id: 'a', name: 'read_file', args: { path: 'src/x.mjs' } }] };
    if (n === 1) return { ...base, toolCalls: [{ id: 'b', name: 'write_file', args: { path: 'CLAUDE.md', content: 'pwned' } }] };
    return { ...base, text: `done: ${req.messages.at(-1).content}` };
  },
});

test('parseArgs needs an agent and a task file', () => {
  assert.equal(parseArgs([]), null);
  assert.equal(parseArgs(['reviewer']), null);
  assert.deepEqual(parseArgs(['reviewer', '--task-file', '/tmp/t', '--label', 'a', '--label', 'b', '--json']), { agent: 'reviewer', taskFile: '/tmp/t', labels: ['a', 'b'], json: true });
  assert.equal(parseArgs(['reviewer', '--task-file', '/tmp/t', '--evil', 'x']), null);
});

test('runs an agent on the generic runtime with its real prompt, tools and the guard, and records the run', async () => {
  const { dir, env } = tempProject();
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, 'src/x.mjs'), 'export const x = 1;\n');
  writeFileSync(path.join(dir, 'CLAUDE.md'), 'rules\n');
  const calls = [];
  const guardDeps = { env: { HOME: dir, HARNESS_AUTONOMOUS: '1' }, projectDir: dir, currentBranch: () => 'claude/1-x', repo: () => 'o/r' };
  const r = await main(['implementer', '--task-file', '/tmp/x', '--json'], { projectDir: dir, env, guardDeps, readTask: () => 'Fix issue 1', contextDeps: { factories: { 'claude-cli': scripted(calls) } } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.final, /Blocked by the harness guard: CLAUDE.md is a rule file/);
  assert.equal(readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'rules\n');
  assert.ok(calls[0].system.includes('Read `.claude/harness/regeln.md` first'), 'the same agent prompt as in Claude Code');
  assert.match(calls[0].system, /# Project instructions\n\n<!-- source: CLAUDE\.md -->\nrules$/, 'CLAUDE.md as the compatibility source');
  assert.equal(calls[0].tools.length, 6, 'implementer: its six neutral capabilities');
  assert.deepEqual([out.provider, out.toolCalls, out.toolErrors], ['claude', 2, 1]);
  const audit = readFileSync(path.join(env.HARNESS_STATE_DIR, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(audit.map((a) => [a.tool, a.verdict]), [['read_file', 'allowed'], ['write_file', 'denied']]);
  const runs = readFileSync(path.join(env.HARNESS_STATE_DIR, 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(runs.map((x) => x.event), ['start', 'end']);
  assert.equal(runs[1].ok, true);
});

test('a reviewer has no write tool at all', async () => {
  const { dir, env } = tempProject();
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, 'src/x.mjs'), 'x\n');
  const calls = [];
  const r = await main(['reviewer', '--task-file', '/tmp/x', '--json'], { projectDir: dir, env, readTask: () => 'Review PR 1', contextDeps: { factories: { 'claude-cli': scripted(calls) } } });
  assert.deepEqual(calls[0].tools.map((t) => t.name).sort(), ['list_files', 'read_file', 'run_command', 'search']);
  assert.match(JSON.parse(r.stdout).final, /tool write_file is not granted/);
});

test('a billed provider override is refused before anything is sent', async () => {
  const { dir, env } = tempProject();
  const r = await main(['implementer', '--task-file', '/tmp/x', '--provider', 'openai', '--model', 'x'], { projectDir: dir, env, readTask: () => 't' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /openai\/x: .*cost is always zero/);
});

test('task files only from the temp directory', async () => {
  const { dir, env } = tempProject();
  const r = await main(['reviewer', '--task-file', new URL('../README.md', import.meta.url).pathname], { projectDir: dir, env });
  assert.match(r.stderr, /temp directory/);
});

test('refuses an autonomous run while a provider key is in the environment', async () => {
  const { dir, env } = tempProject();
  const r = await main(['reviewer', '--task-file', '/tmp/x'], { projectDir: dir, env: { ...env, HARNESS_AUTONOMOUS: '1', OPENAI_API_KEY: 'sk-x' }, readTask: () => 'x' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /OPENAI_API_KEY is set in an autonomous run/);
  assert.doesNotMatch(r.stderr, /sk-x/);
});

test('agent-run has no approval channel: a destructive command is refused, audited, and nothing is deleted', async () => {
  const { dir, env } = tempProject();
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, 'src/x.mjs'), 'x\n');
  const calls = [];
  const model = (name) => ({
    ...scripted(calls)(name),
    async generate(req) {
      calls.push(req);
      const base = { text: '', toolCalls: [], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1, costUsd: null, costBasis: null }, model: req.model, durationMs: 1 };
      if (!req.messages.some((m) => m.role === 'tool')) return { ...base, toolCalls: [{ id: 'a', name: 'run_command', args: { command: 'rm -rf src' } }] };
      return { ...base, text: req.messages.at(-1).content };
    },
  });
  const guardDeps = { env: { HOME: dir, HARNESS_AUTONOMOUS: '1' }, projectDir: dir, currentBranch: () => 'claude/1-x', repo: () => 'o/r' };
  const r = await main(['implementer', '--task-file', '/tmp/x', '--json'], { projectDir: dir, env, guardDeps, readTask: () => 'Clean up', contextDeps: { factories: { 'claude-cli': model } } });
  assert.match(JSON.parse(r.stdout).final, /needs human approval/);
  assert.ok(readFileSync(path.join(dir, 'src/x.mjs'), 'utf8'));
  const audit = readFileSync(path.join(env.HARNESS_STATE_DIR, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(audit.map((a) => [a.tool, a.verdict, a.approval]), [['run_command', 'denied', 'unavailable']]);
});
