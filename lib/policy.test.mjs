import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, mergeConfig } from './config.mjs';
import { candidatePolicy, dataPolicy, modelPolicy, providerPolicy } from './policy.mjs';

const withOpenAI = (extra = {}) => mergeConfig(DEFAULT_CONFIG, mergeConfig({
  providers: { openai: { enabled: true, models: [{ id: 'gpt-x', tier: 'strong' }] }, ollama: { enabled: true, models: [{ id: 'llama', tier: 'fast' }] } },
  policy: { providerAllowlist: ['claude', 'ollama', 'openai'] },
}, extra));

test('a billed provider is refused while the zero-cost limit is in force, even if enabled and allowlisted', () => {
  const d = providerPolicy(withOpenAI(), 'openai');
  assert.equal(d.allowed, false);
  assert.match(d.reasons.join(), /cost is always zero/);
  assert.equal(providerPolicy(withOpenAI({ policy: { allowBilledApi: true } }), 'openai').allowed, true);
});

test('a provider off the allowlist never gets project data', () => {
  const c = withOpenAI({ policy: { allowBilledApi: true, providerAllowlist: ['claude'] } });
  assert.match(providerPolicy(c, 'openai').reasons.join(), /providerAllowlist/);
  assert.equal(providerPolicy(c, 'nope').allowed, false);
});

test('models must be configured and on the model allowlist if there is one', () => {
  const c = withOpenAI({ policy: { allowBilledApi: true, modelAllowlist: { openai: ['other'] } } });
  assert.equal(modelPolicy(c, 'openai', 'unknown').allowed, false);
  assert.match(modelPolicy(c, 'openai', 'gpt-x').reasons.join(), /modelAllowlist/);
});

test('local-only categories go only to local providers', () => {
  const c = withOpenAI({ policy: { localOnlyCategories: ['security'] } });
  assert.equal(dataPolicy(c, 'claude', { category: 'security' }).allowed, false);
  assert.equal(dataPolicy(c, 'ollama', { category: 'security' }).allowed, true);
  assert.equal(dataPolicy(c, 'claude', { category: 'coding' }).allowed, true);
  assert.equal(dataPolicy(c, 'claude', { localOnly: true }).allowed, false);
  assert.equal(candidatePolicy(c, 'ollama', 'llama', { category: 'security' }).allowed, true);
});
