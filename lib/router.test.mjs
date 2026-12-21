import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, mergeConfig } from './config.mjs';
import { classifyTask, route, targetTier } from './router.mjs';

const cfg = (patch = {}) => mergeConfig(DEFAULT_CONFIG, patch);
const multi = (patch = {}) => cfg(mergeConfig({
  policy: { allowBilledApi: true, providerAllowlist: ['claude', 'ollama', 'openai', 'xai'] },
  providers: {
    openai: { enabled: true, models: [{ id: 'o-strong', tier: 'strong' }, { id: 'o-fast', tier: 'fast', price: { input: 0.1, output: 0.4 } }] },
    xai: { enabled: true, models: [{ id: 'grok-b', tier: 'balanced' }] },
    ollama: { enabled: true, models: [{ id: 'llama', tier: 'fast' }] },
  },
  agents: { implementer: { runtime: 'generic' }, reviewer: { runtime: 'generic' }, planner: { runtime: 'generic' }, 'security-reviewer': { runtime: 'generic' } },
}, patch));

test('classifyTask: Dependabot patch, docs-only and security', () => {
  assert.deepEqual(classifyTask({ author: 'dependabot[bot]', title: 'chore(deps): bump vitest from 2.1.0 to 2.2.1' }), { category: 'maintenance', complexity: 'simple', fastLane: true, reasons: ['Dependabot patch/minor update'], signals: ['maintenance'] });
  assert.equal(classifyTask({ author: 'dependabot[bot]', title: 'chore(deps): bump vitest from 2.1.0 to 3.0.0' }).fastLane, false);
  assert.equal(classifyTask({ files: ['README.md', 'docs/guide.md'] }).fastLane, true);
  assert.equal(classifyTask({ files: ['docs/adr/0003-x.md'] }).fastLane, false, 'ADRs are not the fast lane');
  assert.equal(classifyTask({ title: 'fix: escape names in export (XSS)' }).category, 'security');
  assert.equal(classifyTask({ title: 'refactor: split parser' }).category, 'refactor');
  assert.equal(classifyTask({ labels: ['bug'], title: 'Crash on empty list' }).category, 'bugfix');
  assert.equal(classifyTask({ agent: 'planner' }).complexity, 'complex');
});

test('classifyTask: a reviewer reviews (category review), a security topic goes to security', () => {
  assert.equal(classifyTask({ agent: 'reviewer', title: 'feat: add sum' }).category, 'review');
  assert.equal(classifyTask({ agent: 'reviewer', title: 'feat: encrypt the export' }).category, 'security');
  const docs = classifyTask({ agent: 'reviewer', files: ['README.md'] });
  assert.equal(docs.fastLane, true);
});

test('defaults reproduce the existing model rules of the orchestrator', () => {
  const c = cfg();
  const r = (agent, t = {}) => route(c, { agent, task: classifyTask({ agent, ...t }) });
  assert.equal(r('reviewer', { files: ['README.md'] }).dispatchModel, 'sonnet');
  assert.equal(r('reviewer', { author: 'dependabot[bot]', title: 'chore(deps): bump a from 1.0.0 to 1.0.1' }).dispatchModel, 'sonnet');
  assert.equal(r('reviewer', { title: 'feat: x' }).dispatchModel, null, 'default model otherwise');
  assert.equal(r('security-reviewer', { files: ['README.md'] }).dispatchModel, null, 'security never downgraded');
  assert.equal(r('implementer', { title: 'feat: x' }).dispatchModel, null);
  assert.equal(r('planner').runtime, 'claude-code');
});

test('route never picks a billed provider while the zero-cost limit holds, and says why', () => {
  const c = multi({ policy: { allowBilledApi: false } });
  const d = route(c, { agent: 'implementer', task: classifyTask({ title: 'feat: x' }) });
  assert.ok(['claude', 'ollama'].includes(d.provider));
  const openai = d.candidates.find((x) => x.provider === 'openai');
  assert.match(openai.excluded.join(), /cost is always zero/);
});

test('a subscription choice never falls back to a billed API, even with billed APIs allowed', () => {
  const d = route(multi(), { agent: 'implementer', task: classifyTask({ title: 'feat: x' }) });
  assert.equal(d.provider, 'claude');
  assert.ok(d.fallbacks.every((f) => !['openai', 'xai'].includes(f.provider)), JSON.stringify(d.fallbacks));
  assert.match(d.reasons.join(), /no fallback to a per-token billed API/);
  // From a billed API, falling back to another billed API or to a subscription is fine.
  const api = route(multi({ providers: { claude: { enabled: false } } }), { agent: 'implementer', task: classifyTask({ title: 'feat: x' }) });
  assert.equal(api.provider, 'openai');
  assert.ok(api.fallbacks.some((f) => f.provider === 'xai'));
});

test('route works with Anthropic disabled completely', () => {
  const c = multi({ providers: { claude: { enabled: false } } });
  const d = route(c, { agent: 'implementer', task: classifyTask({ title: 'feat: x' }) });
  assert.notEqual(d.provider, 'claude');
  assert.equal(d.provider, 'openai');
  assert.equal(d.model, 'o-strong');
  assert.ok(d.fallbacks.every((f) => f.provider !== 'claude'));
  const claudeCode = cfg({ providers: { claude: { enabled: false } } });
  assert.throws(() => route(claudeCode, { agent: 'implementer', task: classifyTask({}) }), /no allowed model/);
});

test('fast lane prefers the configured fast-lane tier; speed priority moves standard work down', () => {
  const c = multi({ routing: { fastLaneTier: 'fast' }, policy: { providerAllowlist: ['openai', 'xai', 'ollama'] } });
  const docs = route(c, { agent: 'reviewer', task: classifyTask({ agent: 'reviewer', files: ['README.md'] }) });
  assert.equal(docs.tier, 'fast');
  const fast = route(multi({ routing: { priority: 'speed' } }), { agent: 'implementer', task: classifyTask({ title: 'feat: x' }) });
  assert.equal(fast.tier, 'balanced');
});

test('security-reviewer stays on the strong tier whatever the priority', () => {
  const d = route(multi({ routing: { priority: 'cost', fastLaneTier: 'fast' } }), { agent: 'security-reviewer', task: classifyTask({ agent: 'security-reviewer', files: ['README.md'] }) });
  assert.equal(d.tier, 'strong');
  assert.ok(d.candidates.filter((x) => x.tier !== 'strong').every((x) => x.excluded));
});

test('pins: task override > agent > category, and a pin cannot bypass policy', () => {
  const c = multi({ agents: { implementer: { provider: 'xai', model: 'grok-b' } }, routing: { categories: { coding: { provider: 'ollama' } } } });
  assert.equal(route(c, { agent: 'implementer', task: classifyTask({ title: 'feat: x' }) }).provider, 'xai');
  assert.equal(route(c, { agent: 'implementer', task: classifyTask({ title: 'feat: x' }), override: { provider: 'openai', model: 'o-fast' } }).model, 'o-fast');
  assert.equal(route(c, { agent: 'planner', task: classifyTask({ title: 'feat: x', category: 'coding' }) }).provider, 'ollama');
  const noBill = multi({ policy: { allowBilledApi: false } });
  assert.throws(() => route(noBill, { agent: 'implementer', task: classifyTask({}), override: { provider: 'openai', model: 'o-strong' } }), /cost is always zero/);
});

test('local-only categories route to the local provider and fall back only locally', () => {
  const d = route(multi({ policy: { localOnlyCategories: ['security'] } }), { agent: 'reviewer', task: classifyTask({ agent: 'reviewer', title: 'feat: encrypt' }) });
  assert.equal(d.provider, 'ollama');
  assert.deepEqual(d.fallbacks, []);
});

test('measured history overrides the tier prior once there are enough runs', () => {
  const c = multi({ policy: { providerAllowlist: ['openai'] }, providers: { openai: { models: [{ id: 'o-strong', tier: 'strong' }, { id: 'o-strong2', tier: 'strong' }] } } });
  const task = classifyTask({ title: 'feat: x' });
  assert.equal(route(c, { agent: 'implementer', task }).model, 'o-strong', 'config order breaks the tie');
  const stats = new Map([
    ['openai/o-strong/coding', { n: 10, successRate: 0.5, medianMs: 120_000, avgRetries: 1.5 }],
    ['openai/o-strong2/coding', { n: 10, successRate: 0.95, medianMs: 40_000, avgRetries: 0 }],
  ]);
  const d = route(c, { agent: 'implementer', task, stats });
  assert.equal(d.model, 'o-strong2');
  assert.ok(d.reasons.some((r) => r.includes('measured 10 runs')));
  const few = new Map([['openai/o-strong2/coding', { n: 2, successRate: 1, medianMs: 1000, avgRetries: 0 }], ['openai/o-strong/coding', { n: 2, successRate: 0, medianMs: 999_000, avgRetries: 3 }]]);
  assert.equal(route(c, { agent: 'implementer', task, stats: few }).model, 'o-strong', 'too few samples: prior');
});

test('a provider that is down is skipped while others are up', () => {
  const now = Date.now();
  const health = { openai: { consecutiveFailures: 3, lastFailureAt: new Date(now - 60e3).toISOString() } };
  const d = route(multi(), { agent: 'implementer', task: classifyTask({ title: 'feat: x' }), health, now });
  assert.notEqual(d.provider, 'openai');
  assert.match(d.candidates.find((x) => x.provider === 'openai' && x.model === 'o-strong').excluded.join(), /down/);
});

test('the generic runtime needs tool calls or structured output; claude-code accepts only Claude', () => {
  const c = multi({ providers: { xai: { models: [{ id: 'grok-b', tier: 'balanced', tools: false, structuredOutput: 'none' }] } } });
  const d = route(c, { agent: 'implementer', task: classifyTask({ title: 'feat: x' }), override: {} });
  assert.match(d.candidates.find((x) => x.provider === 'xai').excluded.join(), /neither native tool calls nor structured output/);
  const cc = route(multi(), { agent: 'implementer', task: classifyTask({}), override: { runtime: 'claude-code' } });
  assert.equal(cc.provider, 'claude');
});

test('targetTier honours category tier and agent minimum', () => {
  const c = cfg({ routing: { categories: { docs: { tier: 'fast' } } } });
  assert.equal(targetTier(c, { category: 'docs', complexity: 'simple', fastLane: true, reasons: [] }, {}), 'fast');
  assert.equal(targetTier(c, { category: 'docs', complexity: 'simple', fastLane: true, reasons: [] }, { minTier: 'strong' }), 'strong');
});

test('pins come as a pair from the most specific level; an override provider drops an agent model pin', () => {
  const config = mergeConfig(DEFAULT_CONFIG, {
    policy: { providerAllowlist: ['claude', 'ollama'] },
    providers: { ollama: { enabled: true, models: [{ id: 'qwen', tier: 'balanced' }] } },
    agents: { reviewer: { runtime: 'generic', model: 'sonnet' } },
  });
  const r = route(config, { agent: 'reviewer', task: classifyTask({ agent: 'reviewer' }), override: { provider: 'ollama' } });
  assert.deepEqual([r.provider, r.model], ['ollama', 'qwen']);
  assert.ok(r.reasons.includes('pinned by task override'));
  const a = route(config, { agent: 'reviewer', task: classifyTask({ agent: 'reviewer' }) });
  assert.deepEqual([a.provider, a.model], ['claude', 'sonnet']);
  assert.ok(a.reasons.includes('pinned by agent reviewer'));
});

test('local-only covers every category of the task and agent: a forced lower category does not leak', () => {
  const config = mergeConfig(DEFAULT_CONFIG, {
    policy: { providerAllowlist: ['claude', 'ollama'], localOnlyCategories: ['security'] },
    providers: { ollama: { enabled: true, models: [{ id: 'qwen', tier: 'strong' }] } },
    agents: { 'security-reviewer': { runtime: 'generic' }, implementer: { runtime: 'generic' } },
  });
  const forced = route(config, { agent: 'security-reviewer', task: classifyTask({ agent: 'security-reviewer', category: 'review' }) });
  assert.equal(forced.provider, 'ollama');
  const byTitle = route(config, { agent: 'implementer', task: classifyTask({ agent: 'implementer', title: 'fix: XSS in the login form', category: 'coding' }) });
  assert.equal(byTitle.provider, 'ollama');
  assert.equal(route(config, { agent: 'implementer', task: classifyTask({ agent: 'implementer', title: 'feat: add a button' }) }).provider, 'claude');
});
