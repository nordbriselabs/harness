import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, diffFromDefaults, loadConfig, mergeConfig, resolveCredential, saveConfig, storeCredential, validateConfig } from './config.mjs';
import { redact } from './providers/base.mjs';

const fresh = () => mergeConfig(DEFAULT_CONFIG, {});

test('the defaults are valid and keep billed APIs off with only Claude enabled', () => {
  assert.deepEqual(validateConfig(fresh()), []);
  const c = fresh();
  assert.equal(c.policy.allowBilledApi, false);
  assert.deepEqual(Object.entries(c.providers).filter(([, p]) => p.enabled).map(([n]) => n), ['claude']);
  assert.equal(c.harness.maxParallelIssues, 3);
  for (const p of Object.values(c.providers)) if (p.billing === 'api') assert.deepEqual(p.models, [], 'no hard-coded API model ids');
});

test('loadConfig without a file gives the defaults; with a file merges it', () => {
  assert.equal(loadConfig('/x', { env: {}, readFile: () => null }).exists, false);
  const { config } = loadConfig('/x', { env: {}, readFile: () => JSON.stringify({ routing: { priority: 'speed' }, providers: { ollama: { enabled: true, models: [{ id: 'qwen', tier: 'fast' }] } } }) });
  assert.equal(config.routing.priority, 'speed');
  assert.equal(config.routing.mode, 'auto');
  assert.equal(config.providers.ollama.enabled, true);
  assert.equal(config.providers.ollama.baseUrl, 'http://127.0.0.1:11434');
});

test('loadConfig rejects broken JSON and lists every problem', () => {
  assert.throws(() => loadConfig('/x', { env: {}, readFile: () => '{' }), /not valid JSON/);
  assert.throws(() => loadConfig('/x', { env: {}, readFile: () => JSON.stringify({ routing: { priority: 'fastest' }, typo: 1 }) }), /unknown key "typo".*routing.priority/);
});

for (const [name, patch, re] of [
  ['more than 3 parallel issues', { harness: { maxParallelIssues: 4 } }, /maxParallelIssues/],
  ['switching off destructive-action approval', { policy: { requireApprovalForDestructive: false } }, /cannot be switched off/],
  ['downgrading the security review', { agents: { 'security-reviewer': { minTier: 'balanced' } } }, /security-reviewer.minTier must stay strong/],
  ['a credential in headers', { providers: { openai: { headers: { Authorization: 'x' } } } }, /must not carry credentials/],
  ['plain http to a remote host', { providers: { openai: { baseUrl: 'http://api.example.com/v1' } } }, /https/],
  ['a "local" Ollama on a remote host', { providers: { ollama: { baseUrl: 'https://gpu.example.com' } } }, /loopback/],
  ['a non-Claude provider on the claude-code runtime', { agents: { reviewer: { provider: 'openai' } } }, /claude-code runtime runs Claude models only/],
  ['the subscription CLI marked as billed API', { providers: { claude: { billing: 'api', apiKeyEnv: 'X_KEY' } } }, /subscription/],
  ['an allowlist entry for an unknown provider', { policy: { providerAllowlist: ['nope'] } }, /unknown provider nope/],
]) {
  test(`validateConfig refuses ${name}`, () => assert.match(validateConfig(mergeConfig(DEFAULT_CONFIG, patch)).join('; '), re));
}

test('saveConfig writes only the difference, atomically, and is refused in autonomous runs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cfg-'));
  const c = fresh();
  c.routing.priority = 'quality';
  assert.throws(() => saveConfig(dir, c, { HARNESS_AUTONOMOUS: '1' }), /rule file/);
  saveConfig(dir, c, {});
  const saved = JSON.parse(readFileSync(path.join(dir, '.claude/harness.config.json'), 'utf8'));
  assert.deepEqual(saved, { version: 1, routing: { priority: 'quality' } });
  assert.equal(loadConfig(dir, { env: {} }).config.routing.priority, 'quality');
  c.routing.priority = 'nope';
  assert.throws(() => saveConfig(dir, c, {}), /invalid config/);
});

test('diffFromDefaults keeps added providers whole', () => {
  const c = mergeConfig(DEFAULT_CONFIG, { providers: { mistral: { type: 'openai-compatible', enabled: false, billing: 'api', data: 'external', baseUrl: 'https://api.mistral.ai/v1', apiKeyEnv: 'MISTRAL_API_KEY', models: [] } } });
  assert.deepEqual(validateConfig(c), []);
  assert.equal(diffFromDefaults(c).providers.mistral.baseUrl, 'https://api.mistral.ai/v1');
});

test('credentials: env wins, the local store only outside autonomous runs, values get redacted', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cred-'));
  const env = { HOME: home, XDG_CONFIG_HOME: undefined };
  const cfg = fresh().providers.openai;
  assert.deepEqual(resolveCredential(cfg, { env, name: 'openai' }), { value: null, source: null });
  storeCredential('openai', 'test-key-abcdef123456', env);
  const file = path.join(home, '.config/nordbrise-harness/credentials.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(resolveCredential(cfg, { env, name: 'openai' }), { value: 'test-key-abcdef123456', source: 'file' });
  assert.equal(resolveCredential(cfg, { env: { ...env, HARNESS_AUTONOMOUS: '1' }, name: 'openai' }).value, null);
  assert.deepEqual(resolveCredential(cfg, { env: { ...env, OPENAI_API_KEY: 'env-key-0987654321' }, name: 'openai' }), { value: 'env-key-0987654321', source: 'env' });
  assert.equal(redact('key is test-key-abcdef123456 and env-key-0987654321'), 'key is [redacted] and [redacted]');
  assert.throws(() => storeCredential('openai', 'x', { ...env, HARNESS_AUTONOMOUS: '1' }), /founder/);
  storeCredential('openai', null, env);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).openai, undefined);
  assert.ok(existsSync(file));
});

test('billing and data class are checked against the endpoint, not taken on trust', () => {
  const v = (providers) => validateConfig(mergeConfig(DEFAULT_CONFIG, { providers }));
  assert.ok(v({ openai: { billing: 'free' } }).some((p) => /remote API is billed/.test(p)));
  assert.ok(v({ openai: { data: 'local' } }).some((p) => /data "local" needs a loopback/.test(p)));
  assert.ok(v({ claude: { data: 'local' } }).some((p) => /must be "external"/.test(p)));
  assert.ok(v({ xai: { billing: 'subscription' } }).some((p) => /only for the Claude and Codex CLIs/.test(p)));
  assert.deepEqual(v({ lm: { type: 'openai-compatible', enabled: true, billing: 'free', data: 'local', baseUrl: 'http://127.0.0.1:1234/v1', models: [] } }), []);
  assert.ok(v({ openai: { apiKeyEnv: 'GH_TOKEN' } }).some((p) => /ending in _API_KEY/.test(p)));
});

test('the security-reviewer cannot be disabled and category pins must fit every agent runtime', () => {
  const v = (user) => validateConfig(mergeConfig(DEFAULT_CONFIG, user));
  assert.ok(v({ agents: { 'security-reviewer': { enabled: false } } }).some((p) => /cannot be disabled/.test(p)));
  const pin = { policy: { providerAllowlist: ['claude', 'ollama'] }, providers: { ollama: { enabled: true, models: [{ id: 'q', tier: 'strong' }] } }, routing: { categories: { review: { provider: 'ollama' } } } };
  assert.ok(v(pin).some((p) => /cannot run on the claude-code runtime of planner, implementer, reviewer, security-reviewer/.test(p)));
  const generic = Object.fromEntries(['planner', 'implementer', 'reviewer', 'security-reviewer'].map((a) => [a, { runtime: 'generic' }]));
  assert.deepEqual(v({ ...pin, agents: generic }), []);
});

test('an autonomous run takes the config from origin/main, never from the working tree', () => {
  const evil = JSON.stringify({ policy: { allowBilledApi: true } });
  const merged = JSON.stringify({ routing: { priority: 'speed' } });
  const dirty = loadConfig('/p', { env: { HARNESS_AUTONOMOUS: '1' }, readFile: () => evil, gitShow: (_d, spec) => (spec === 'origin/main:.claude/harness.config.json' ? merged : null) });
  assert.equal(dirty.config.policy.allowBilledApi, false);
  assert.equal(dirty.config.routing.priority, 'speed');
  assert.deepEqual([dirty.source, dirty.workingCopyDiffers], ['origin/main', true]);
  const none = loadConfig('/p', { env: { HARNESS_AUTONOMOUS: '1' }, readFile: () => evil, gitShow: () => null });
  assert.deepEqual([none.exists, none.config.policy.allowBilledApi], [false, false]);
  const live = loadConfig('/p', { env: {}, readFile: () => merged, gitShow: () => { throw new Error('not used'); } });
  assert.deepEqual([live.source, live.config.routing.priority], ['working tree', 'speed']);
});
