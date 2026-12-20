import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ProviderError } from './providers/base.mjs';
import { ACTION_SCHEMA, compact, loadAgent, parseAgent, runAgent } from './runtime.mjs';

const usage = { inputTokens: 10, outputTokens: 5, costUsd: null, costBasis: null };
/** A scripted provider: each call returns the next step. */
function fake(name, steps, caps = {}) {
  const calls = [];
  return {
    name, calls,
    capabilities: () => ({ text: true, streaming: false, tools: 'native', structuredOutput: 'schema', sessions: false, usage: true, cancellation: true, ...caps }),
    async generate(req) {
      calls.push(structuredClone({ ...req, signal: undefined }));
      const s = steps.shift();
      if (s instanceof Error) throw s;
      return { text: '', toolCalls: [], stopReason: 'end', usage, model: req.model, durationMs: 1, ...s };
    },
  };
}
const toolbox = () => {
  const done = [];
  return { done, specs: () => [{ name: 'read_file', description: 'read', inputSchema: { type: 'object' } }],
    execute: async (n, a) => { done.push([n, a]); return { ok: n === 'read_file', output: `content of ${a.path}`, verdict: 'allowed' }; } };
};

test('parseAgent reads the real harness agents', async () => {
  for (const name of ['planner', 'implementer', 'reviewer', 'security-reviewer']) {
    const a = parseAgent(readFileSync(new URL(`../agents/${name}.md`, import.meta.url), 'utf8'));
    assert.equal(a.name, name);
    assert.ok(a.body.includes('regeln.md'));
  }
  assert.deepEqual(loadAgent(new URL('..', import.meta.url).pathname, 'reviewer').tools, ['Read', 'Grep', 'Glob', 'Bash']);
  assert.throws(() => loadAgent('/tmp', '../x'), /invalid agent name/);
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(`${tmpdir()}/agents-`);
  mkdirSync(`${dir}/agents`);
  writeFileSync(`${dir}/agents/reviewer.md`, '---\nname: reviewer\ncapabilities: write_file\n---\nagent-written');
  assert.throws(() => loadAgent(dir, 'reviewer'), /not found/, 'a project agents/ folder is not an agent source');
});

test('native tool calls: tool results go back with their ids until a final answer', async () => {
  const p = fake('p', [{ toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a' } }], stopReason: 'tool_use' }, { text: 'done: a' }]);
  const tb = toolbox();
  const r = await runAgent({ candidates: [{ provider: p, model: 'm' }], system: 'S', task: 'T', toolbox: tb });
  assert.equal(r.ok, true);
  assert.equal(r.final, 'done: a');
  assert.deepEqual(tb.done, [['read_file', { path: 'a' }]]);
  assert.deepEqual(p.calls[1].messages.at(-1), { role: 'tool', toolCallId: 'c1', name: 'read_file', content: 'content of a' });
  assert.equal(r.usage.inputTokens, 20);
});

test('JSON action protocol for providers without native tools, with session continuation', async () => {
  const p = fake('cli', [
    { json: { action: 'tool', tool: 'read_file', args: { path: 'x' } }, session: 's1' },
    { json: { action: 'nonsense' }, session: 's1' },
    { json: { action: 'final', answer: 'ok' }, session: 's1' },
  ], { tools: 'none', sessions: true });
  const r = await runAgent({ candidates: [{ provider: p, model: 'm' }], system: 'S', task: 'T', toolbox: toolbox() });
  assert.equal(r.final, 'ok');
  assert.equal(r.invalidActions, 1);
  assert.deepEqual(p.calls[0].schema, ACTION_SCHEMA);
  assert.match(p.calls[0].system, /ONE JSON object/);
  assert.equal(p.calls[0].session, undefined);
  assert.equal(p.calls[1].session, 's1');
  assert.match(p.calls[1].messages.at(-1).content, /^Tool result \(read_file\)/);
});

test('falls back to the next candidate when a provider is down, keeping the history', async () => {
  const a = fake('a', [new ProviderError('unavailable', 'down'), new ProviderError('unavailable', 'down')]);
  const b = fake('b', [{ text: 'from b' }]);
  const events = [];
  const r = await runAgent({ candidates: [{ provider: a, model: 'x' }, { provider: b, model: 'y' }], system: 'S', task: 'T', toolbox: toolbox(), maxRetries: 1, sleep: async () => {}, onEvent: (e) => events.push(e.type) });
  assert.equal(r.provider, 'b');
  assert.equal(r.fallbacks, 1);
  assert.equal(r.retries, 1);
  assert.ok(events.includes('fallback'));
});

test('a policy refusal or auth error of the last candidate fails the run', async () => {
  const a = fake('a', [new ProviderError('policy', 'not allowed')]);
  const b = fake('b', [{ text: 'never' }]);
  await assert.rejects(runAgent({ candidates: [{ provider: a, model: 'x' }, { provider: b, model: 'y' }], system: 'S', task: 'T', toolbox: toolbox() }), { kind: 'policy' });
  assert.equal(b.calls.length, 0);
});

test('stops at maxTurns', async () => {
  const steps = Array.from({ length: 5 }, (_, i) => ({ toolCalls: [{ id: `c${i}`, name: 'read_file', args: { path: 'a' } }] }));
  const r = await runAgent({ candidates: [{ provider: fake('p', steps), model: 'm' }], system: 'S', task: 'T', toolbox: toolbox(), maxTurns: 3 });
  assert.deepEqual([r.ok, r.stopReason, r.turns], [false, 'max_turns', 3]);
});

test('a provider with neither tools nor structured output is refused for tool work', async () => {
  const p = fake('p', [], { tools: 'none', structuredOutput: 'none' });
  await assert.rejects(runAgent({ candidates: [{ provider: p, model: 'm' }], system: 'S', task: 'T', toolbox: toolbox() }), { kind: 'not_supported' });
});

test('compact elides old tool outputs but keeps the task and the recent turns', () => {
  const msgs = [{ role: 'user', content: 'task' }, ...Array.from({ length: 10 }, (_, i) => ({ role: 'tool', content: 'x'.repeat(1000), toolCallId: `${i}` }))];
  compact(msgs, 5000);
  assert.equal(msgs[0].content, 'task');
  assert.match(msgs[1].content, /elided/);
  assert.equal(msgs.at(-1).content.length, 1000);
});

test('a final answer that reports failed native tool calls is re-prompted, not accepted', async () => {
  const p = fake('cli', [
    { json: { action: 'final', answer: '1. write_file: <tool_use_error>Error: No such tool available: write_file</tool_use_error>' } },
    { json: { action: 'tool', tool: 'read_file', args: { path: 'a' } } },
    { json: { action: 'final', answer: 'done' } },
  ], { tools: 'none' });
  const r = await runAgent({ candidates: [{ provider: p, model: 'm' }], system: 'S', task: 'T', toolbox: toolbox() });
  assert.deepEqual([r.final, r.nativeMisses, r.toolCalls], ['done', 1, 1]);
  assert.match(p.calls[1].messages.at(-1).content, /Native tool calls do not exist/);
});

test('native misses have their own budget: the third one fails the run instead of passing as a result', async () => {
  const miss = { json: { action: 'final', answer: 'No such tool available: read_file' } };
  const p = fake('cli', [{ json: { action: 'nope' } }, { json: { action: 'nope' } }, miss, miss, miss], { tools: 'none' });
  const r = await runAgent({ candidates: [{ provider: p, model: 'm' }], system: 'S', task: 'T', toolbox: toolbox() });
  assert.deepEqual([r.ok, r.stopReason, r.invalidActions, r.nativeMisses], [false, 'invalid_action', 2, 2]);
});

test('a tool action without args gets empty args', async () => {
  const tb = toolbox();
  const p = fake('cli', [{ json: { action: 'tool', tool: 'read_file' } }, { json: { action: 'final', answer: 'ok' } }], { tools: 'none' });
  const r = await runAgent({ candidates: [{ provider: p, model: 'm' }], system: 'S', task: 'T', toolbox: tb });
  assert.deepEqual([r.invalidActions, tb.done], [0, [['read_file', {}]]]);
});

test('usage totals are null as soon as one turn did not report them; mixed cost bases are marked', async () => {
  const turn = (u) => ({ json: { action: 'tool', tool: 'read_file', args: { path: 'a' } }, usage: u });
  const p = fake('cli', [turn({ inputTokens: 1, outputTokens: 1, costUsd: 0.5, costBasis: 'estimate' }), { json: { action: 'final', answer: 'x' }, usage: { inputTokens: 2, outputTokens: 2, costUsd: null, costBasis: null } }], { tools: 'none' });
  const r = await runAgent({ candidates: [{ provider: p, model: 'm' }], system: 'S', task: 'T', toolbox: toolbox() });
  assert.deepEqual([r.usage.inputTokens, r.usage.costUsd], [3, null]);
  const q = fake('cli', [turn({ inputTokens: 1, outputTokens: 1, costUsd: 0.2, costBasis: 'list-price-equivalent' }), { json: { action: 'final', answer: 'x' }, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.1, costBasis: 'estimate' } }], { tools: 'none' });
  const s = await runAgent({ candidates: [{ provider: q, model: 'm' }], system: 'S', task: 'T', toolbox: toolbox() });
  assert.deepEqual([Math.round(s.usage.costUsd * 10) / 10, s.usage.costBasis], [0.3, 'mixed']);
  const b = fake('cli', [new ProviderError('bad_response', 'no structured output'), { json: { action: 'final', answer: 'x' } }], { tools: 'none' });
  const t = await runAgent({ candidates: [{ provider: b, model: 'm' }], system: 'S', task: 'T', toolbox: toolbox() });
  assert.deepEqual([t.usage.inputTokens, t.usage.costUsd], [null, null]);
});

test('a turn without structured output is re-prompted twice, then the run fails', async () => {
  const bad = () => new ProviderError('bad_response', 'claude CLI returned no structured output');
  const p = fake('cli', [bad(), { json: { action: 'final', answer: 'ok' } }], { tools: 'none' });
  const r = await runAgent({ candidates: [{ provider: p, model: 'm' }], system: 'S', task: 'T', toolbox: toolbox() });
  assert.deepEqual([r.ok, r.final, r.invalidActions], [true, 'ok', 1]);
  assert.match(p.calls[1].messages.at(-1).content, /not a valid action/);
  const q = fake('cli', [bad(), bad(), bad()], { tools: 'none' });
  await assert.rejects(runAgent({ candidates: [{ provider: q, model: 'm' }], system: 'S', task: 'T', toolbox: toolbox() }), { kind: 'bad_response' });
  assert.equal(q.calls.length, 3);
});

test('projectInstructions is the text of loadInstructions (compatibility)', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { projectInstructions } = await import('./runtime.mjs');
  const dir = mkdtempSync(`${tmpdir()}/pi-`);
  assert.equal(projectInstructions(dir), '');
  mkdirSync(`${dir}/.claude/harness`, { recursive: true });
  writeFileSync(`${dir}/.claude/harness/regeln.md`, '# Shared rules\nCost is always zero.\n');
  writeFileSync(`${dir}/CLAUDE.md`, '# proj\n\n@.claude/harness/regeln.md\n\n## Stack\n');
  assert.match(projectInstructions(dir), /Cost is always zero[\s\S]*# proj[\s\S]*## Stack/);
});

test('parseAgent: a missing capabilities line falls back to tools, an empty one grants nothing', () => {
  assert.equal(parseAgent('---\nname: a\ntools: Read\n---\nx').capabilities, null);
  assert.deepEqual(parseAgent('---\nname: a\ncapabilities:\n---\nx').capabilities, []);
  assert.deepEqual(parseAgent('---\nname: a\ncapabilities: read_file, search\n---\nx').capabilities, ['read_file', 'search']);
});
