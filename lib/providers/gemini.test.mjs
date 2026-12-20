import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGemini, stripSchema } from './gemini.mjs';
import { ProviderError, collect } from './base.mjs';
import { startMockServer } from '../testing/http-mock.mjs';

const KEY = 'AIzaTESTabcdefghijklmnopqrstuvwxyz012345';
const TOOL = { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } };
const SCHEMA = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } }, required: ['ok'] };
const USER = [{ role: 'user', content: 'hi' }];

async function setup(t, handler, { cfg = {}, deps = {} } = {}) {
  const srv = await startMockServer(handler);
  t.after(() => srv.close());
  const provider = createGemini('google', {
    type: 'gemini', enabled: true, billing: 'api', data: 'external', baseUrl: `${srv.url}/v1beta`, apiKeyEnv: 'GEMINI_API_KEY',
    models: [
      { id: 'gemini-pro', tier: 'strong', price: { input: 1.25, output: 10 }, contextWindow: 1000000, structuredOutput: 'schema' },
      { id: 'gemini-lite', tier: 'fast', tools: false },
    ],
    ...cfg,
  }, { apiKey: KEY, ...deps });
  return { srv, provider };
}

const answer = (parts, finishReason = 'STOP', usageMetadata = { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 }) => ({
  json: { candidates: [{ content: { role: 'model', parts }, finishReason }], usageMetadata },
});

async function rejectsKind(p, kind) {
  const err = await p.then(() => null, (e) => e);
  assert.ok(err instanceof ProviderError, `expected ProviderError, got ${err}`);
  assert.equal(err.kind, kind, err.message);
  return err;
}

test('request shape: path, key header only, contents and tools', async (t) => {
  const { srv, provider } = await setup(t, () => answer([{ text: 'ok' }]));
  await provider.generate({
    model: 'models/gemini-pro', system: 'Be brief.', maxTokens: 64, temperature: 0.5, tools: [TOOL],
    messages: [
      { role: 'user', content: 'read a, b' },
      { role: 'assistant', content: 'Sure.', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a' } }, { id: 'c2', name: 'read_file', args: { path: 'b' }, thoughtSignature: 'sig' }] },
      { role: 'tool', toolCallId: 'c1', name: 'read_file', content: 'A' },
      { role: 'tool', toolCallId: 'c2', content: 'B' },
    ],
  });
  const r = srv.requests[0];
  assert.equal(r.method, 'POST');
  assert.equal(r.url, '/v1beta/models/gemini-pro:generateContent');
  assert.equal(r.headers['x-goog-api-key'], KEY);
  assert.ok(!r.url.includes(KEY));
  assert.ok(!r.url.includes('key='));
  assert.deepEqual(r.body.systemInstruction, { parts: [{ text: 'Be brief.' }] });
  assert.deepEqual(r.body.contents, [
    { role: 'user', parts: [{ text: 'read a, b' }] },
    { role: 'model', parts: [{ text: 'Sure.' }, { functionCall: { name: 'read_file', args: { path: 'a' } } }, { functionCall: { name: 'read_file', args: { path: 'b' } }, thoughtSignature: 'sig' }] },
    { role: 'user', parts: [
      { functionResponse: { name: 'read_file', response: { content: 'A' } } },
      { functionResponse: { name: 'read_file', response: { content: 'B' } } },
    ] },
  ]);
  assert.deepEqual(r.body.tools, [{ functionDeclarations: [{ name: 'read_file', description: 'Read a file', parameters: TOOL.inputSchema }] }]);
  assert.deepEqual(r.body.generationConfig, { maxOutputTokens: 64, temperature: 0.5 });
});

test('plain text result with usage and stop reasons', async (t) => {
  let finish = 'STOP';
  const { srv, provider } = await setup(t, () => answer([{ text: 'Hel' }, { text: 'thinking', thought: true }, { text: 'lo' }], finish,
    { promptTokenCount: 8, candidatesTokenCount: 4, thoughtsTokenCount: 6 }));
  const r = await provider.generate({ model: 'gemini-pro', messages: USER });
  assert.equal(srv.requests[0].body.systemInstruction, undefined);
  assert.deepEqual(srv.requests[0].body.generationConfig, {});
  assert.equal(r.text, 'Hello');
  assert.equal(r.stopReason, 'end');
  assert.equal(r.model, 'gemini-pro');
  assert.ok(r.durationMs >= 0);
  assert.deepEqual(r.usage, { inputTokens: 8, outputTokens: 10, costUsd: (8 * 1.25 + 10 * 10) / 1e6, costBasis: 'estimate' });
  finish = 'MAX_TOKENS';
  const m = await provider.generate({ model: 'unpriced', messages: USER });
  assert.equal(m.stopReason, 'max_tokens');
  assert.equal(m.usage.costUsd, null);
  assert.equal(m.usage.costBasis, null);
  finish = 'RECITATION';
  assert.equal((await provider.generate({ model: 'gemini-pro', messages: USER })).stopReason, 'other');
});

test('function calls become tool calls with synthesized ids', async (t) => {
  const { provider } = await setup(t, () => answer([
    { functionCall: { name: 'read_file', args: { path: 'x' } } },
    { functionCall: { name: 'read_file', args: { path: 'y' } }, thoughtSignature: 'abc' },
  ]));
  const r = await provider.generate({ model: 'gemini-pro', tools: [TOOL], messages: USER });
  assert.equal(r.stopReason, 'tool_use');
  const ids = r.toolCalls.map((c) => c.id);
  assert.ok(ids.every((id) => /^call_[0-9a-f-]{12}$/.test(id)) && new Set(ids).size === 2, 'synthesized ids are unique, also across turns');
  assert.deepEqual(r.toolCalls.map(({ id, ...c }) => c), [
    { name: 'read_file', args: { path: 'x' } },
    { name: 'read_file', args: { path: 'y' }, thoughtSignature: 'abc' },
  ]);
});

test('safety block and empty candidates are bad responses', async (t) => {
  let blocked = true;
  const { provider } = await setup(t, () => ({ json: blocked ? { promptFeedback: { blockReason: 'SAFETY' } } : { candidates: [] } }));
  const e = await rejectsKind(provider.generate({ model: 'gemini-pro', messages: USER }), 'bad_response');
  assert.match(e.message, /safety filter \(SAFETY\)/);
  blocked = false;
  await rejectsKind(provider.generate({ model: 'gemini-pro', messages: USER }), 'bad_response');
  blocked = true;
  await rejectsKind(collect(provider.stream({ model: 'gemini-pro', messages: USER })), 'bad_response');
});

test('structured output: json mode by default, schema mode adds a cleaned responseSchema', async (t) => {
  const { srv, provider } = await setup(t, () => answer([{ text: '{"ok":true}' }]));
  const r = await provider.generate({ model: 'gemini-lite', schema: SCHEMA, messages: USER });
  assert.deepEqual(r.json, { ok: true });
  const g1 = srv.requests[0].body;
  assert.deepEqual(g1.generationConfig, { responseMimeType: 'application/json' });
  assert.match(g1.systemInstruction.parts[0].text, /^Answer with one JSON object that matches this JSON Schema: /);
  await provider.generate({ model: 'gemini-pro', system: 'S', schema: SCHEMA, messages: USER });
  const g2 = srv.requests[1].body;
  assert.deepEqual(g2.generationConfig, {
    responseMimeType: 'application/json', responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  });
  assert.match(g2.systemInstruction.parts[0].text, /^S\n\nAnswer with one JSON object/);
});

test('stripSchema removes keys recursively but keeps property names', () => {
  assert.deepEqual(stripSchema({
    $schema: 'x', type: 'object', additionalProperties: false,
    properties: { additionalProperties: { type: 'object', additionalProperties: true }, list: { type: 'array', items: { type: 'object', additionalProperties: false } } },
  }), {
    type: 'object',
    properties: { additionalProperties: { type: 'object' }, list: { type: 'array', items: { type: 'object' } } },
  });
});

test('tools on a model without tools are not supported; no request sent', async (t) => {
  const { srv, provider } = await setup(t, () => answer([]));
  await rejectsKind(provider.generate({ model: 'gemini-lite', tools: [TOOL], messages: USER }), 'not_supported');
  assert.equal(srv.requests.length, 0);
});

test('streaming: text deltas, function call, final usage', async (t) => {
  const chunk = (parts, extra = {}) => ({ candidates: [{ content: { role: 'model', parts }, ...extra }] });
  const { srv, provider } = await setup(t, () => ({
    sse: [
      chunk([{ text: 'Hel' }]),
      chunk([{ text: 'lo' }], { }),
      { ...chunk([{ functionCall: { name: 'read_file', args: { path: 'z' } } }], { finishReason: 'STOP' }), usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 7 } },
    ],
  }));
  const events = [];
  for await (const e of provider.stream({ model: 'gemini-pro', tools: [TOOL], messages: USER })) events.push(e);
  assert.equal(srv.requests[0].url, '/v1beta/models/gemini-pro:streamGenerateContent?alt=sse');
  assert.equal(srv.requests[0].headers['x-goog-api-key'], KEY);
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'Hello');
  assert.deepEqual(events.filter((e) => e.type === 'tool_call').map(({ call: { id, ...c } }) => c), [{ name: 'read_file', args: { path: 'z' } }]);
  const done = events.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.result.stopReason, 'tool_use');
  assert.equal(done.result.text, 'Hello');
  assert.equal(done.result.usage.inputTokens, 9);
  assert.equal(done.result.usage.outputTokens, 7);
});

test('streaming structured output and in-stream errors', async (t) => {
  let fail = false;
  const { provider } = await setup(t, () => ({
    sse: fail
      ? [{ candidates: [{ content: { parts: [{ text: 'x' }] } }] }, { error: { code: 503, message: 'overloaded', status: 'UNAVAILABLE' } }]
      : [{ candidates: [{ content: { parts: [{ text: '{"ok":' }] } }] }, { candidates: [{ content: { parts: [{ text: 'false}' }] }, finishReason: 'STOP' }] }],
  }));
  const r = await collect(provider.stream({ model: 'gemini-pro', schema: SCHEMA, messages: USER }));
  assert.deepEqual(r.json, { ok: false });
  fail = true;
  await rejectsKind(collect(provider.stream({ model: 'gemini-pro', messages: USER })), 'unavailable');
});

test('HTTP errors map to kinds, invalid key 400 counts as auth', async (t) => {
  let status = 401;
  const { provider } = await setup(t, () => {
    if (status === 400) return { status, json: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } } };
    if (status === 429) return { status, headers: { 'retry-after': '2' }, json: { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } } };
    return { status, json: { error: { code: status } } };
  });
  await rejectsKind(provider.generate({ model: 'gemini-pro', messages: USER }), 'auth');
  status = 400;
  await rejectsKind(provider.generate({ model: 'gemini-pro', messages: USER }), 'auth');
  await rejectsKind(collect(provider.stream({ model: 'gemini-pro', messages: USER })), 'auth');
  status = 429;
  const e = await rejectsKind(provider.generate({ model: 'gemini-pro', messages: USER }), 'rate_limit');
  assert.equal(e.retryable, true);
  assert.equal(e.retryAfterMs, 2000);
  status = 500;
  await rejectsKind(provider.generate({ model: 'gemini-pro', messages: USER }), 'unavailable');
});

test('an echoed key never reaches the error message', async (t) => {
  const { provider } = await setup(t, (req) => ({ status: 403, text: `key ${req.headers['x-goog-api-key']} has no access` }));
  const e = await rejectsKind(provider.generate({ model: 'gemini-pro', messages: USER }), 'permission');
  assert.ok(!e.message.includes(KEY), e.message);
});

test('timeout and cancellation', async (t) => {
  const { provider } = await setup(t, () => ({ delayMs: 400, ...answer([{ text: 'late' }]) }));
  await rejectsKind(provider.generate({ model: 'gemini-pro', messages: USER, timeoutMs: 50 }), 'timeout');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 20);
  await rejectsKind(provider.generate({ model: 'gemini-pro', messages: USER, signal: ac.signal }), 'cancelled');
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 20);
  await rejectsKind(collect(provider.stream({ model: 'gemini-pro', messages: USER, signal: ac2.signal })), 'cancelled');
});

test('missing key: auth error and no request', async (t) => {
  const { srv, provider } = await setup(t, () => answer([]), { deps: { apiKey: null } });
  const e = await rejectsKind(provider.generate({ model: 'gemini-pro', messages: USER }), 'auth');
  assert.match(e.message, /GEMINI_API_KEY/);
  await rejectsKind(collect(provider.stream({ model: 'gemini-pro', messages: USER })), 'auth');
  await rejectsKind(provider.listModels(), 'auth');
  assert.equal(srv.requests.length, 0);
});

test('listModels keeps generateContent models and follows pages', async (t) => {
  const { srv, provider } = await setup(t, (req) => ({
    json: req.url.includes('pageToken=p2')
      ? { models: [{ name: 'models/gemini-lite', supportedGenerationMethods: ['generateContent'] }] }
      : { models: [
        { name: 'models/gemini-pro', inputTokenLimit: 1048576, supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
      ], nextPageToken: 'p2' },
  }));
  assert.deepEqual(await provider.listModels({}), [{ id: 'gemini-pro', contextWindow: 1048576 }, { id: 'gemini-lite' }]);
  assert.equal(srv.requests.length, 2);
  assert.match(srv.requests[0].url, /^\/v1beta\/models(\?|$)/);
  assert.equal(srv.requests[0].method, 'GET');
  assert.equal(srv.requests[0].headers['x-goog-api-key'], KEY);
  assert.ok(!srv.requests.some((r) => r.url.includes(KEY)));
});

test('capabilities with model-level overrides', async (t) => {
  const { provider } = await setup(t, () => ({}));
  assert.deepEqual(provider.capabilities('gemini-pro'), {
    text: true, streaming: true, tools: 'native', structuredOutput: 'schema', sessions: false, usage: true, cancellation: true, contextWindow: 1000000,
  });
  assert.equal(provider.capabilities('models/gemini-pro').contextWindow, 1000000);
  assert.equal(provider.capabilities('gemini-lite').tools, 'none');
  assert.equal(provider.capabilities('gemini-lite').structuredOutput, 'json');
  const { provider: p2 } = await setup(t, () => ({}), { cfg: { structuredOutput: 'schema' } });
  assert.equal(p2.capabilities('gemini-lite').structuredOutput, 'schema');
});
