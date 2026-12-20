import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenAICompatible } from './openai-compatible.mjs';
import { ProviderError, collect } from './base.mjs';
import { startMockServer } from '../testing/http-mock.mjs';

const KEY = 'xai-TESTKEYabcdefghijklmnop0123456789';
const TOOL = { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } };
const SCHEMA = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };

/** Starts a mock server and an adapter pointing at it. */
async function setup(t, handler, { cfg = {}, deps = {} } = {}) {
  const srv = await startMockServer(handler);
  t.after(() => srv.close());
  const provider = createOpenAICompatible('xai', {
    type: 'openai-compatible', enabled: true, billing: 'api', data: 'external', baseUrl: `${srv.url}/v1/`,
    apiKeyEnv: 'XAI_API_KEY', headers: { 'x-extra': 'yes' },
    models: [{ id: 'grok-4', tier: 'strong', price: { input: 3, output: 15 }, contextWindow: 256000 }, { id: 'grok-mini', tier: 'fast', tools: false, structuredOutput: 'json' }],
    ...cfg,
  }, { apiKey: KEY, ...deps });
  return { srv, provider };
}

const completion = (message, finish = 'stop', usage = { prompt_tokens: 10, completion_tokens: 5 }) => ({
  json: { id: 'x', model: 'grok-4-0709', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }], usage },
});

/** @param {Promise<unknown>} p @param {string} kind */
async function rejectsKind(p, kind) {
  const err = await p.then(() => null, (e) => e);
  assert.ok(err instanceof ProviderError, `expected ProviderError, got ${err}`);
  assert.equal(err.kind, kind, err.message);
  return err;
}

test('request shape: path, auth header, headers, message and tool conversion', async (t) => {
  const { srv, provider } = await setup(t, () => completion({ content: 'hi' }));
  await provider.generate({
    model: 'grok-4', system: 'Be brief.', maxTokens: 100, temperature: 0.2, tools: [TOOL],
    messages: [
      { role: 'user', content: 'read a' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a' } }] },
      { role: 'tool', toolCallId: 'c1', name: 'read_file', content: 'A' },
    ],
  });
  const r = srv.requests[0];
  assert.equal(r.method, 'POST');
  assert.equal(r.url, '/v1/chat/completions');
  assert.equal(r.headers.authorization, `Bearer ${KEY}`);
  assert.equal(r.headers['x-extra'], 'yes');
  assert.ok(!r.url.includes(KEY));
  assert.deepEqual(r.body.messages, [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'read a' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'A' },
  ]);
  assert.deepEqual(r.body.tools, [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: TOOL.inputSchema } }]);
  assert.equal(r.body.max_tokens, 100);
  assert.equal(r.body.temperature, 0.2);
  assert.equal(r.body.stream, undefined);
});

test('optional fields are omitted', async (t) => {
  const { srv, provider } = await setup(t, () => completion({ content: 'hi' }));
  await provider.generate({ model: 'grok-4', messages: [{ role: 'user', content: 'x' }] });
  const b = srv.requests[0].body;
  assert.deepEqual(Object.keys(b).sort(), ['messages', 'model']);
});

test('plain text result with usage, cost estimate and stop reason', async (t) => {
  const { provider } = await setup(t, () => completion({ content: 'Hello' }));
  const r = await provider.generate({ model: 'grok-4', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.text, 'Hello');
  assert.deepEqual(r.toolCalls, []);
  assert.equal(r.stopReason, 'end');
  assert.equal(r.model, 'grok-4');
  assert.equal(typeof r.durationMs, 'number');
  assert.deepEqual(r.usage, { inputTokens: 10, outputTokens: 5, costUsd: (10 * 3 + 5 * 15) / 1e6, costBasis: 'estimate' });
});

test('no configured price: cost stays null', async (t) => {
  const { provider } = await setup(t, () => completion({ content: 'x' }, 'length'));
  const r = await provider.generate({ model: 'unlisted', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.stopReason, 'max_tokens');
  assert.equal(r.usage.costUsd, null);
  assert.equal(r.usage.costBasis, null);
});

test('tool calls are parsed into objects', async (t) => {
  const { provider } = await setup(t, () => completion({
    content: null, tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/a.mjs"}' } }],
  }, 'tool_calls'));
  const r = await provider.generate({ model: 'grok-4', tools: [TOOL], messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.stopReason, 'tool_use');
  assert.equal(r.text, '');
  assert.deepEqual(r.toolCalls, [{ id: 'call_9', name: 'read_file', args: { path: 'src/a.mjs' } }]);
});

test('unparseable tool arguments are a bad response', async (t) => {
  const { provider } = await setup(t, () => completion({
    content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }],
  }, 'tool_calls'));
  await rejectsKind(provider.generate({ model: 'grok-4', tools: [TOOL], messages: [{ role: 'user', content: 'x' }] }), 'bad_response');
});

test('structured output with json_schema', async (t) => {
  const { srv, provider } = await setup(t, () => completion({ content: '{"ok":true}' }));
  const r = await provider.generate({ model: 'grok-4', schema: SCHEMA, messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual(r.json, { ok: true });
  assert.deepEqual(srv.requests[0].body.response_format, { type: 'json_schema', json_schema: { name: 'result', schema: SCHEMA } });
});

test('structured output in json mode appends the schema instruction', async (t) => {
  const { srv, provider } = await setup(t, () => completion({ content: '```json\n{"ok":false}\n```' }));
  const r = await provider.generate({ model: 'grok-mini', system: 'S', schema: SCHEMA, messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual(r.json, { ok: false });
  const b = srv.requests[0].body;
  assert.deepEqual(b.response_format, { type: 'json_object' });
  assert.equal(b.messages[0].role, 'system');
  assert.ok(b.messages[0].content.startsWith('S\n\nAnswer with one JSON object that matches this JSON Schema: '));
  assert.ok(b.messages[0].content.includes(JSON.stringify(SCHEMA)));
});

test('invalid structured output is a bad response', async (t) => {
  const { provider } = await setup(t, () => completion({ content: 'not json' }));
  await rejectsKind(provider.generate({ model: 'grok-4', schema: SCHEMA, messages: [{ role: 'user', content: 'x' }] }), 'bad_response');
});

test('tools on a model without tools are not supported, no request sent', async (t) => {
  const { srv, provider } = await setup(t, () => completion({ content: 'x' }));
  await rejectsKind(provider.generate({ model: 'grok-mini', tools: [TOOL], messages: [{ role: 'user', content: 'x' }] }), 'not_supported');
  assert.equal(srv.requests.length, 0);
});

test('streaming: text deltas, tool call from fragments, final usage', async (t) => {
  const chunk = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
  const { srv, provider } = await setup(t, () => ({
    sse: [
      chunk({ role: 'assistant', content: 'Hel' }),
      chunk({ content: 'lo' }),
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"b"}' } }] }),
      chunk({}, 'tool_calls'),
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } },
      '[DONE]',
    ],
  }));
  const events = [];
  for await (const ev of provider.stream({ model: 'grok-4', tools: [TOOL], messages: [{ role: 'user', content: 'x' }] })) events.push(ev);
  assert.equal(srv.requests[0].body.stream, true);
  assert.deepEqual(srv.requests[0].body.stream_options, { include_usage: true });
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'Hello');
  assert.deepEqual(events.filter((e) => e.type === 'tool_call').map((e) => e.call), [{ id: 'call_1', name: 'read_file', args: { path: 'b' } }]);
  const done = events.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.result.text, 'Hello');
  assert.equal(done.result.stopReason, 'tool_use');
  assert.equal(done.result.usage.inputTokens, 7);
  assert.equal(done.result.usage.outputTokens, 3);
});

test('streaming structured output fills json', async (t) => {
  const { provider } = await setup(t, () => ({
    sse: [{ choices: [{ index: 0, delta: { content: '{"ok":' } }] }, { choices: [{ index: 0, delta: { content: 'true}' }, finish_reason: 'stop' }] }, '[DONE]'],
  }));
  const r = await collect(provider.stream({ model: 'grok-4', schema: SCHEMA, messages: [{ role: 'user', content: 'x' }] }));
  assert.deepEqual(r.json, { ok: true });
  assert.equal(r.usage.inputTokens, null);
});

test('HTTP errors map to kinds', async (t) => {
  const answers = {
    401: { status: 401, json: { error: { message: 'bad key' } } },
    429: { status: 429, headers: { 'retry-after': '2' }, json: { error: { message: 'slow down' } } },
    500: { status: 500, text: 'oops' },
  };
  let next = 401;
  const { provider } = await setup(t, () => answers[next]);
  const req = { model: 'grok-4', messages: [{ role: 'user', content: 'x' }] };
  await rejectsKind(provider.generate(req), 'auth');
  next = 429;
  const e = await rejectsKind(provider.generate(req), 'rate_limit');
  assert.equal(e.retryable, true);
  assert.equal(e.retryAfterMs, 2000);
  next = 500;
  await rejectsKind(provider.generate(req), 'unavailable');
  next = 429;
  await rejectsKind(collect(provider.stream(req)), 'rate_limit');
});

test('an echoed key never reaches the error message', async (t) => {
  const { provider } = await setup(t, (req) => ({ status: 401, text: `invalid key ${req.headers.authorization.slice(7)} for this account` }));
  const e = await rejectsKind(provider.generate({ model: 'grok-4', messages: [{ role: 'user', content: 'x' }] }), 'auth');
  assert.ok(!e.message.includes(KEY), e.message);
  assert.ok(!String(e.stack).includes(KEY));
});

test('timeout and cancellation', async (t) => {
  const { provider } = await setup(t, () => ({ delayMs: 400, ...completion({ content: 'late' }) }));
  const req = { model: 'grok-4', messages: [{ role: 'user', content: 'x' }] };
  await rejectsKind(provider.generate({ ...req, timeoutMs: 50 }), 'timeout');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 20);
  await rejectsKind(provider.generate({ ...req, signal: ac.signal }), 'cancelled');
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 20);
  await rejectsKind(collect(provider.stream({ ...req, signal: ac2.signal })), 'cancelled');
});

test('deps.timeoutMs applies when the request has none', async (t) => {
  const { provider } = await setup(t, () => ({ delayMs: 400, ...completion({ content: 'late' }) }), { deps: { timeoutMs: 50 } });
  await rejectsKind(provider.generate({ model: 'grok-4', messages: [{ role: 'user', content: 'x' }] }), 'timeout');
});

test('missing key: auth error and no request', async (t) => {
  const { srv, provider } = await setup(t, () => completion({ content: 'x' }), { deps: { apiKey: null } });
  const e = await rejectsKind(provider.generate({ model: 'grok-4', messages: [{ role: 'user', content: 'x' }] }), 'auth');
  assert.match(e.message, /XAI_API_KEY/);
  await rejectsKind(collect(provider.stream({ model: 'grok-4', messages: [{ role: 'user', content: 'x' }] })), 'auth');
  await rejectsKind(provider.listModels(), 'auth');
  assert.equal(srv.requests.length, 0);
});

test('listModels', async (t) => {
  const { srv, provider } = await setup(t, () => ({ json: { object: 'list', data: [{ id: 'grok-4' }, { id: 'grok-3-mini' }] } }));
  assert.deepEqual(await provider.listModels({}), [{ id: 'grok-4' }, { id: 'grok-3-mini' }]);
  assert.equal(srv.requests[0].method, 'GET');
  assert.equal(srv.requests[0].url, '/v1/models');
  assert.equal(srv.requests[0].headers.authorization, `Bearer ${KEY}`);
});

test('capabilities with model-level overrides', async (t) => {
  const { provider } = await setup(t, () => ({}), { cfg: { structuredOutput: 'schema' } });
  assert.equal(provider.billing, 'api');
  assert.equal(provider.type, 'openai-compatible');
  assert.deepEqual(provider.capabilities('grok-4'), {
    text: true, streaming: true, tools: 'native', structuredOutput: 'schema', sessions: false, usage: true, cancellation: true, contextWindow: 256000,
  });
  const mini = provider.capabilities('grok-mini');
  assert.equal(mini.tools, 'none');
  assert.equal(mini.structuredOutput, 'json');
  assert.equal(mini.contextWindow, undefined);
  const { provider: ds } = await setup(t, () => ({}), { cfg: { structuredOutput: 'json' } });
  assert.equal(ds.capabilities('other').structuredOutput, 'json');
});

test('a keyless local server (no apiKeyEnv) gets no authorization header; a configured key that is missing is an auth error', async (t) => {
  const { srv, provider } = await setup(t, () => completion({ content: 'hi' }), { cfg: { apiKeyEnv: undefined, billing: 'free', data: 'local', headers: undefined }, deps: { apiKey: undefined } });
  const r = await provider.generate({ model: 'grok-4', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.text, 'hi');
  assert.equal(srv.requests[0].headers.authorization, undefined);
  const { provider: keyed } = await setup(t, () => completion({ content: 'hi' }), { deps: { apiKey: undefined } });
  await rejectsKind(keyed.generate({ model: 'grok-4', messages: [{ role: 'user', content: 'x' }] }), 'auth');
});
