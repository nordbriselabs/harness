import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { goodModel, tempProject } from './testing/fixtures.mjs';
import { applyChanges, assignments, checkProvider, explainRoute, openContext, snapshot, testProvider } from './control.mjs';
import { APP_JS, INDEX_HTML } from './ui.mjs';

test('snapshot shows real providers, agents and assignments, and never a credential', () => {
  const { dir, env } = tempProject();
  const ctx = openContext(dir, { env: { ...env, OPENAI_API_KEY: 'sk-live-secret-value-0123456789' } });
  const s = snapshot(ctx);
  assert.deepEqual(s.providers.map((p) => p.name), ['claude', 'anthropic', 'openai', 'xai', 'google', 'deepseek', 'codex', 'ollama']);
  assert.equal(s.providers.find((p) => p.name === 'openai').credential, 'env');
  assert.ok(!JSON.stringify(s).includes('sk-live-secret-value'), 'no key in the snapshot');
  assert.deepEqual(s.agents.map((a) => a.name), ['implementer', 'planner', 'reviewer', 'security-reviewer']);
  assert.deepEqual(s.agents.find((a) => a.name === 'reviewer').tools.sort(), ['list_files', 'read_file', 'run_command', 'search']);
  assert.ok(s.agents.every((a) => a.definition === 'neutral' && a.capabilities?.length), 'all harness agents use neutral capabilities');
  assert.equal(s.assignments.reviewer.fastLane.dispatchModel, 'sonnet');
  assert.equal(s.assignments['security-reviewer'].fastLane.dispatchModel, null);
});

test('applyChanges validates, saves only the diff, and is refused in autonomous runs', () => {
  const { dir, env } = tempProject();
  const ctx = openContext(dir, { env });
  applyChanges(ctx, { 'providers.ollama.enabled': true, 'providers.ollama.models': [{ id: 'qwen3', tier: 'fast' }], 'routing.priority': 'speed' });
  const saved = JSON.parse(readFileSync(path.join(dir, '.claude/harness.config.json'), 'utf8'));
  assert.deepEqual(saved, { version: 1, providers: { ollama: { enabled: true, models: [{ id: 'qwen3', tier: 'fast' }] } }, routing: { priority: 'speed' } });
  assert.throws(() => applyChanges(ctx, { 'routing.priority': 'yolo' }), /routing.priority/);
  assert.throws(() => applyChanges(ctx, { 'policy.requireApprovalForDestructive': false }), /cannot be changed/);
  assert.throws(() => applyChanges(ctx, { 'agents.__proto__.x': 1 }), /cannot be changed|invalid path/);
  assert.throws(() => applyChanges(ctx, { 'agents.security-reviewer.minTier': 'fast' }), /security/);
  const auto = openContext(dir, { env: { ...env, HARNESS_AUTONOMOUS: '1' } });
  assert.throws(() => applyChanges(auto, { 'routing.priority': 'cost' }), /rule file/);
});

test('switching providers by config: Claude off, Ollama on for every agent on the generic runtime', () => {
  const { dir, env } = tempProject();
  const ctx = openContext(dir, { env });
  applyChanges(ctx, {
    'providers.claude.enabled': false, 'providers.ollama.enabled': true, 'providers.ollama.models': [{ id: 'qwen3', tier: 'strong' }],
    'agents.planner.runtime': 'generic', 'agents.implementer.runtime': 'generic', 'agents.reviewer.runtime': 'generic', 'agents.security-reviewer.runtime': 'generic',
  });
  for (const v of Object.values(assignments(ctx))) assert.deepEqual([v.standard.provider, v.standard.model, v.standard.runtime], ['ollama', 'qwen3', 'generic']);
  assert.throws(() => explainRoute(ctx, { agent: 'reviewer', override: { runtime: 'claude-code' } }), /no allowed model/);
});

test('testProvider runs every capability for real against the adapter and records health', async () => {
  const { dir, env } = tempProject();
  const ctx = openContext(dir, { env, factories: { 'claude-cli': (n) => goodModel(n) } });
  const r = await testProvider(ctx, 'claude');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(Object.fromEntries(Object.entries(r.results).map(([k, v]) => [k, v.status])), { text: 'pass', structured: 'pass', toolCall: 'pass', streaming: 'pass' });
  assert.equal(r.mode, 'JSON action protocol');
  assert.equal(ctx.store.health().claude.state, 'up');
});

test('testProvider refuses a billed provider while billing is off; checkProvider records failures', async () => {
  const { dir, env } = tempProject();
  const ctx = openContext(dir, { env, factories: { 'openai-compatible': (n) => ({ ...goodModel(n), async listModels() { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } }) } });
  await assert.rejects(testProvider(ctx, 'openai'), /cost is always zero/);
  const c = await checkProvider(ctx, 'openai');
  assert.deepEqual([c.ok, c.kind], [false, 'unavailable']);
  assert.equal(ctx.store.health().openai.consecutiveFailures, 1);
  const auto = openContext(dir, { env: { ...env, HARNESS_AUTONOMOUS: '1' } });
  assert.equal((await checkProvider(auto, 'openai')).kind, 'policy');
});

test('the UI renders data only as text and loads no external assets', () => {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function/.test(APP_JS));
  assert.ok(!/https?:\/\//.test(INDEX_HTML + APP_JS.replace(/'http:\/\/'|"http:\/\/"/g, '')));
  assert.ok(APP_JS.includes("authorization: 'Bearer ' + token"));
});
