// Opt-in live integration tests against a REAL provider. Skipped unless the founder starts them
// on purpose; CI and autonomous runs never do. Results of a skipped run are not live results.
//
//   HARNESS_LIVE=1 HARNESS_LIVE_PROVIDER=<openai|xai|local> HARNESS_LIVE_MODEL=<id> node --test lib/providers/live.test.mjs
//
// openai and xai need OPENAI_API_KEY / XAI_API_KEY and are billed per token: running them is a
// cost decision for the founder (hard limit 1), not for an agent. `local` needs
// HARNESS_LIVE_BASE_URL, a loopback OpenAI-compatible endpoint such as llama.cpp's llama-server
// (`http://127.0.0.1:8088/v1`), and costs nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runAgent } from '../runtime.mjs';
import { createToolbox } from '../tools.mjs';
import { createOpenAICompatible } from './openai-compatible.mjs';

const PRESETS = {
  openai: { baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', billing: 'api', data: 'external' },
  xai: { baseUrl: 'https://api.x.ai/v1', apiKeyEnv: 'XAI_API_KEY', billing: 'api', data: 'external' },
  local: { baseUrl: process.env.HARNESS_LIVE_BASE_URL, apiKeyEnv: undefined, billing: 'free', data: 'local' },
};
const name = process.env.HARNESS_LIVE_PROVIDER ?? '';
const preset = PRESETS[name];
const model = process.env.HARNESS_LIVE_MODEL ?? '';

function skipReason() {
  if (process.env.HARNESS_AUTONOMOUS === '1') return 'never in autonomous runs';
  if (process.env.HARNESS_LIVE !== '1') return 'live tests are opt-in (HARNESS_LIVE=1)';
  if (!preset) return `HARNESS_LIVE_PROVIDER must be one of ${Object.keys(PRESETS).join(', ')}`;
  if (!model) return 'HARNESS_LIVE_MODEL is not set';
  if (preset.apiKeyEnv && !process.env[preset.apiKeyEnv]) return `${preset.apiKeyEnv} is not set`;
  if (name === 'local' && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(preset.baseUrl ?? '')) return 'HARNESS_LIVE_BASE_URL must be a loopback URL';
  return null;
}
const skip = skipReason();
const opts = { skip: skip ?? false, timeout: 300_000 };

const make = (overrides = {}) => createOpenAICompatible(name, {
  type: 'openai-compatible', enabled: true, ...preset, models: [{ id: model, tier: 'strong' }], ...overrides,
}, { apiKey: preset?.apiKeyEnv ? process.env[preset.apiKeyEnv] : undefined, timeoutMs: 240_000 });

function project() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'live-')));
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, 'src/greeting.mjs'), "export const greeting = 'helo';\n");
  return dir;
}
const toolbox = (dir) => createToolbox({ projectDir: dir, allowed: ['read_file', 'list_files', 'search', 'edit_file', 'write_file'],
  guardDeps: { env: { HOME: '/nonexistent-home', HARNESS_AUTONOMOUS: '1' }, projectDir: dir, currentBranch: () => 'claude/1-live', repo: () => 'o/r' } });

test(`LIVE ${name}/${model}: plain text`, opts, async () => {
  const r = await make().generate({ model, messages: [{ role: 'user', content: 'Answer with the single word: pong' }], maxTokens: 20 });
  assert.match(r.text.toLowerCase(), /pong/);
});

test(`LIVE ${name}/${model}: structured output follows the schema`, opts, async () => {
  const schema = { type: 'object', properties: { sum: { type: 'integer' } }, required: ['sum'], additionalProperties: false };
  const r = await make().generate({ model, messages: [{ role: 'user', content: 'What is 19 + 23? Answer as JSON.' }], schema, maxTokens: 50 });
  assert.equal(r.json?.sum, 42);
});

test(`LIVE ${name}/${model}: full tool loop edits a file`, opts, async () => {
  const dir = project();
  const r = await runAgent({ candidates: [{ provider: make(), model }], system: 'You fix typos in the project using the tools.',
    task: 'src/greeting.mjs has a typo in the greeting string. Read it, fix "helo" to "hello" with edit_file, then answer "done".', toolbox: toolbox(dir), maxTurns: 8 });
  assert.equal(r.ok, true, r.stopReason);
  assert.ok(r.toolCalls >= 2, 'read and edit');
  assert.equal(readFileSync(path.join(dir, 'src/greeting.mjs'), 'utf8'), "export const greeting = 'hello';\n");
});

test(`LIVE ${name}/${model}: errors are classified (unknown model, bad key)`, opts, async () => {
  const err = await make().generate({ model: 'no-such-model-nordbrise', messages: [{ role: 'user', content: 'x' }], maxTokens: 5 }).then(() => null, (e) => e);
  // A local server may ignore the model id and answer anyway; a cloud API must refuse.
  if (name !== 'local') assert.ok(['invalid_request', 'permission'].includes(err?.kind), `kind ${err?.kind}`);
  if (preset.apiKeyEnv) {
    const bad = createOpenAICompatible(name, { type: 'openai-compatible', enabled: true, ...preset, models: [] }, { apiKey: 'sk-invalid-nordbrise-live-test' });
    const e2 = await bad.generate({ model, messages: [{ role: 'user', content: 'x' }], maxTokens: 5 }).then(() => null, (e) => e);
    assert.equal(e2?.kind, 'auth');
  }
});

test(`LIVE ${name}/${model}: fallback to the next candidate after a failing endpoint`, opts, async () => {
  const dir = project();
  const broken = make({ baseUrl: 'http://127.0.0.1:9/v1', billing: 'free', data: 'local', apiKeyEnv: undefined });
  const r = await runAgent({ candidates: [{ provider: broken, model }, { provider: make(), model }], system: 'Answer briefly.',
    task: 'Answer "ok" without using tools.', toolbox: toolbox(dir), maxTurns: 3, maxRetries: 0 });
  assert.equal(r.ok, true, r.stopReason);
  assert.equal(r.fallbacks, 1);
});

test(`LIVE ${name}/${model}: the conversation continues across turns (history replay)`, opts, async () => {
  const p = make();
  const first = [{ role: 'user', content: 'Remember the code word "fjord-17". Reply only "noted".' }];
  const r1 = await p.generate({ model, messages: first, maxTokens: 20 });
  const r2 = await p.generate({ model, messages: [...first, { role: 'assistant', content: r1.text }, { role: 'user', content: 'What was the code word? Reply with it only.' }], maxTokens: 20 });
  assert.match(r2.text, /fjord-17/);
});
