import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, mergeConfig } from './config.mjs';
import { aggregate, recommend, splitKey } from './optimize.mjs';

const runs = (provider, model, category, n, ok, ms, extra = {}) => Array.from({ length: n }, (_, i) => ({ event: 'end', provider, model, category, ok: i < ok, durationMs: ms, ...extra }));

test('aggregate per model and category with measured figures only', () => {
  const s = aggregate([...runs('a', 'm', 'coding', 4, 3, 1000, { toolCalls: 10, toolErrors: 1, costUsd: 0.01, costBasis: 'estimate' }), { event: 'start', provider: 'a', model: 'm' }]);
  const st = s.get('a/m/coding');
  assert.equal(st.n, 4);
  assert.equal(st.successRate, 0.75);
  assert.equal(st.toolErrorRate, 0.1);
  assert.equal(st.costBasis, 'estimate');
  assert.ok(Math.abs(st.costPerSuccess - 0.04 / 3) < 1e-9);
  assert.equal(s.get('a/m/*').n, 4);
  assert.equal(aggregate(runs('a', 'm', 'coding', 2, 2, 5)).get('a/m/coding').costPerSuccess, null, 'no cost data: null, not 0');
});

test('recommend finds unreliable, slow, retry-heavy and expensive models, with evidence', () => {
  const c = mergeConfig(DEFAULT_CONFIG, {});
  const s = aggregate([
    ...runs('x', 'slow', 'coding', 6, 6, 100_000, { costUsd: 0.5, costBasis: 'estimate' }),
    ...runs('y', 'fast', 'coding', 6, 6, 20_000, { costUsd: 0.01, costBasis: 'estimate' }),
    ...runs('z', 'flaky', 'docs', 6, 2, 1000, { retries: 2 }),
  ]);
  const kinds = recommend(c, s).map((r) => `${r.kind}:${r.subject}`);
  assert.ok(kinds.includes('slow:x/slow'));
  assert.ok(kinds.includes('expensive:x/slow'));
  assert.ok(kinds.includes('unreliable:z/flaky'));
  assert.ok(kinds.includes('retries:z/flaky'));
  assert.ok(recommend(c, s).every((r) => r.evidence));
});

test('recommend suggests a better assignment but never touches the security review or the policy', () => {
  const c = mergeConfig(DEFAULT_CONFIG, {});
  const s = aggregate([...runs('claude', 'inherit', 'review', 6, 3, 60_000), ...runs('ollama', 'q', 'review', 6, 6, 30_000), ...runs('claude', 'inherit', 'security', 6, 3, 60_000), ...runs('ollama', 'q', 'security', 6, 6, 30_000)]);
  const recs = recommend(c, s, { routeFor: () => ({ provider: 'claude', model: 'inherit' }) });
  const a = recs.filter((r) => r.kind === 'assignment');
  assert.deepEqual(a.map((r) => r.subject), ['reviewer']);
  assert.deepEqual(a[0].suggestion, { path: 'agents.reviewer', value: { provider: 'ollama', model: 'q' } });
  assert.ok(recs.every((r) => !r.suggestion?.path.startsWith('policy')));
});

test('too few samples give no recommendations; GitHub fix rounds point at handoffs', () => {
  const c = mergeConfig(DEFAULT_CONFIG, {});
  assert.deepEqual(recommend(c, aggregate(runs('z', 'flaky', 'docs', 2, 0, 1))), []);
  assert.equal(recommend(c, new Map(), { github: { fixRounds: { perPr: 1.4 } } })[0].kind, 'handoffs');
});

test('model ids with a slash keep working: keys are split around the model', () => {
  assert.deepEqual(splitKey('ollama/library/qwen/coding'), { provider: 'ollama', model: 'library/qwen', category: 'coding' });
  const runs = Array.from({ length: 6 }, () => ({ event: 'end', provider: 'ollama', model: 'library/qwen', category: 'coding', ok: false, durationMs: 1000 }));
  const recs = recommend(mergeConfig(DEFAULT_CONFIG, {}), aggregate(runs));
  assert.ok(recs.some((r) => r.kind === 'unreliable' && r.subject === 'ollama/library/qwen'));
});
