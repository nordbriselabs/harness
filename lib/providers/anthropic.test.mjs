import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnthropic } from './anthropic.mjs';
import { ProviderError, collect } from './base.mjs';
import { startMockServer } from '../testing/http-mock.mjs';

const KEY = 'sk-ant-api03-TESTabcdefghijklmnopqrstuvwxyz';
const TOOL = { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } };
const SCHEMA = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
const USER = [{ role: 'user', content: 'hi' }];

async function setup(t, handler, { cfg = {}, deps = {} } = {}) {
  const srv = await startMockServer(handler);
  t.after(() => srv.close());
  const provider = createAnthropic('anthropic', {
    type: 'anthropic', enabled: true, billing: 'api', data: 'external', baseUrl: srv.url, apiKeyEnv: 'ANTHROPIC_API_KEY',
    models: [{ id: 'claude-x', tier: 'strong', price: { input: 3, output: 15 }, contextWindow: 200000 }, { id: 'claude-small', tier: 'fast', tools: false, structuredOutput: 'json' }],
    ...cfg,
  }, { apiKey: KEY, ...deps });
  return { srv, provider };
}

const message = (content, stop = 'end_turn', usage = { input_tokens: 12, output_tokens: 4 }) => ({
  json: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x-2026', content, stop_reason: stop, usage },
});

async function rejectsKind(p, kind) {
  const err = await p.then(() => null, (e) => e);
  assert.ok(err instanceof ProviderError, `expected ProviderError, got ${err}`);
  assert.equal(err.kind, kind, err.message);
  return err;
}

test('request shape: path, headers, message and tool conversion', async (t) => {
  const { srv, provider } = await setup(t, () => message([{ type: 'text', text: 'ok' }]));
  await provider.generate({
    model: 'claude-x', system: 'Be brief.', temperature: 0, tools: [TOOL],
    messages: [
      { role: 'user', content: 'read a and b' },
      { role: 'assistant', content: 'Reading.', toolCalls: [{ id: 't1', name: 'read_file', args: { path: 'a' } }, { id: 't2', name: 'read_file', args: { path: 'b' } }] },
      { role: 'tool', toolCallId: 't1', name: 'read_file', content: 'A' },
      { role: 'tool', toolCallId: 't2', name: 'read_file', content: 'B' },
    ],
  });
  const r = srv.requests[0];
  assert.equal(r.method, 'POST');
  assert.equal(r.url, '/v1/messages');
  assert.equal(r.headers['x-api-key'], KEY);
  assert.equal(r.headers['anthropic-version'], '2023-06-01');
  assert.equal(r.headers.authorization, undefined);
  assert.ok(!r.url.includes(KEY));
  assert.equal(r.body.model, 'claude-x');
  assert.equal(r.body.max_tokens, 8192);
  assert.equal(r.body.system, 'Be brief.');
  assert.equal(r.body.temperature, 0);
  assert.deepEqual(r.body.messages, [
    { role: 'user', content: 'read a and b' },
    { role: 'assistant', content: [
      { type: 'text', text: 'Reading.' },
      { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a' } },
      { type: 'tool_use', id: 't2', name: 'read_file', input: { path: 'b' } },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'A' }, { type: 'tool_result', tool_use_id: 't2', content: 'B' }] },
  ]);
  assert.deepEqual(r.body.tools, [{ name: 'read_file', description: 'Read a file', input_schema: TOOL.inputSchema }]);
});

test('plain text result with usage and stop reasons', async (t) => {
  let stop = 'end_turn';
  const { srv, provider } = await setup(t, () => message([{ type: 'text', text: 'Hel' }, { type: 'text', text: 'lo' }], stop));
  const r = await provider.generate({ model: 'claude-x', maxTokens: 50, messages: USER });
  assert.equal(srv.requests[0].body.max_tokens, 50);
  assert.equal(srv.requests[0].body.system, undefined);
  assert.equal(r.text, 'Hello');
  assert.equal(r.stopReason, 'end');
  assert.equal(r.model, 'claude-x');
  assert.ok(r.durationMs >= 0);
  assert.deepEqual(r.usage, { inputTokens: 12, outputTokens: 4, costUsd: (12 * 3 + 4 * 15) / 1e6, costBasis: 'estimate' });
  stop = 'max_tokens';
  assert.equal((await provider.generate({ model: 'other', messages: USER })).stopReason, 'max_tokens');
  stop = 'refusal';
  const other = await provider.generate({ model: 'other', messages: USER });
  assert.equal(other.stopReason, 'other');
  assert.equal(other.usage.costUsd, null);
  assert.equal(other.usage.costBasis, null);
});

test('tool use blocks become tool calls', async (t) => {
  const { provider } = await setup(t, () => message([
    { type: 'text', text: 'Let me look.' },
    { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'x' } },
  ], 'tool_use'));
  const r = await provider.generate({ model: 'claude-x', tools: [TOOL], messages: USER });
  assert.equal(r.stopReason, 'tool_use');
  assert.equal(r.text, 'Let me look.');
  assert.deepEqual(r.toolCalls, [{ id: 'toolu_1', name: 'read_file', args: { path: 'x' } }]);
});

test('structured output forces the respond tool', async (t) => {
  const { srv, provider } = await setup(t, () => message([{ type: 'tool_use', id: 'toolu_2', name: 'respond', input: { ok: true } }], 'tool_use'));
  const r = await provider.generate({ model: 'claude-x', schema: SCHEMA, messages: USER });
  assert.deepEqual(r.json, { ok: true });
  assert.equal(r.text, '{"ok":true}');
  assert.deepEqual(r.toolCalls, []);
  assert.equal(r.stopReason, 'end');
  const b = srv.requests[0].body;
  assert.deepEqual(b.tools, [{ name: 'respond', description: 'Return the answer', input_schema: SCHEMA }]);
  assert.deepEqual(b.tool_choice, { type: 'tool', name: 'respond' });
});

test('structured output in json mode parses the text', async (t) => {
  const { srv, provider } = await setup(t, () => message([{ type: 'text', text: '{"ok":false}' }]));
  const r = await provider.generate({ model: 'claude-small', schema: SCHEMA, messages: USER });
  assert.deepEqual(r.json, { ok: false });
  assert.match(srv.requests[0].body.system, /^Answer with one JSON object that matches this JSON Schema: /);
  assert.equal(srv.requests[0].body.tool_choice, undefined);
});

test('schema together with tools is not supported; no request sent', async (t) => {
  const { srv, provider } = await setup(t, () => message([]));
  await rejectsKind(provider.generate({ model: 'claude-x', schema: SCHEMA, tools: [TOOL], messages: USER }), 'not_supported');
  await rejectsKind(provider.generate({ model: 'claude-small', tools: [TOOL], messages: USER }), 'not_supported');
  assert.equal(srv.requests.length, 0);
});

const ev = (type, data) => ({ event: type, data: { type, ...data } });

test('streaming: text deltas, tool call from json fragments, usage', async (t) => {
  const { srv, provider } = await setup(t, () => ({
    sse: [
      ev('message_start', { message: { id: 'm', usage: { input_tokens: 20, output_tokens: 1 } } }),
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      ev('ping', {}),
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hel' } }),
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'lo' } }),
      ev('content_block_stop', { index: 0 }),
      ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_9', name: 'read_file', input: {} } }),
      ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '' } }),
      ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"path": "s' } }),
      ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: 'rc"}' } }),
      ev('content_block_stop', { index: 1 }),
      ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 30 } }),
      ev('message_stop', {}),
    ],
  }));
  const events = [];
  for await (const e of provider.stream({ model: 'claude-x', tools: [TOOL], messages: USER })) events.push(e);
  assert.equal(srv.requests[0].body.stream, true);
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'Hello');
  assert.deepEqual(events.filter((e) => e.type === 'tool_call').map((e) => e.call), [{ id: 'toolu_9', name: 'read_file', args: { path: 'src' } }]);
  const done = events.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.result.stopReason, 'tool_use');
  assert.equal(done.result.usage.inputTokens, 20);
  assert.equal(done.result.usage.outputTokens, 30);
});

test('streaming structured output', async (t) => {
  const { provider } = await setup(t, () => ({
    sse: [
      ev('message_start', { message: { usage: { input_tokens: 5 } } }),
      ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_r', name: 'respond', input: {} } }),
      ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"ok":' } }),
      ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: 'true}' } }),
      ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 6 } }),
      ev('message_stop', {}),
    ],
  }));
  const r = await collect(provider.stream({ model: 'claude-x', schema: SCHEMA, messages: USER }));
  assert.deepEqual(r.json, { ok: true });
  assert.equal(r.stopReason, 'end');
  assert.deepEqual(r.toolCalls, []);
});

test('streaming: bad tool json and error events', async (t) => {
  let mode = 'badjson';
  const { provider } = await setup(t, () => ({
    sse: mode === 'badjson'
      ? [ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'x', name: 'read_file' } }),
        ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"pa' } }), ev('message_stop', {})]
      : [ev('message_start', { message: { usage: { input_tokens: 1 } } }), ev('error', { error: { type: mode, message: 'busy' } })],
  }));
  const req = { model: 'claude-x', tools: [TOOL], messages: USER };
  await rejectsKind(collect(provider.stream(req)), 'bad_response');
  mode = 'overloaded_error';
  await rejectsKind(collect(provider.stream(req)), 'unavailable');
  mode = 'rate_limit_error';
  await rejectsKind(collect(provider.stream(req)), 'rate_limit');
  mode = 'api_error';
  await rejectsKind(collect(provider.stream(req)), 'unknown');
});

test('HTTP errors map to kinds', async (t) => {
  let status = 401;
  const { provider } = await setup(t, () => (status === 429
    ? { status, headers: { 'retry-after': '2' }, json: { type: 'error', error: { type: 'rate_limit_error' } } }
    : { status, json: { type: 'error', error: { type: 'x' } } }));
  await rejectsKind(provider.generate({ model: 'claude-x', messages: USER }), 'auth');
  status = 429;
  const e = await rejectsKind(provider.generate({ model: 'claude-x', messages: USER }), 'rate_limit');
  assert.equal(e.retryable, true);
  assert.equal(e.retryAfterMs, 2000);
  status = 500;
  await rejectsKind(provider.generate({ model: 'claude-x', messages: USER }), 'unavailable');
  status = 529;
  await rejectsKind(collect(provider.stream({ model: 'claude-x', messages: USER })), 'unavailable');
});

test('an echoed key never reaches the error message', async (t) => {
  const { provider } = await setup(t, (req) => ({ status: 401, text: `key ${req.headers['x-api-key']} rejected` }));
  const e = await rejectsKind(provider.generate({ model: 'claude-x', messages: USER }), 'auth');
  assert.ok(!e.message.includes(KEY), e.message);
});

test('timeout and cancellation', async (t) => {
  const { provider } = await setup(t, () => ({ delayMs: 400, ...message([{ type: 'text', text: 'late' }]) }));
  await rejectsKind(provider.generate({ model: 'claude-x', messages: USER, timeoutMs: 50 }), 'timeout');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 20);
  await rejectsKind(provider.generate({ model: 'claude-x', messages: USER, signal: ac.signal }), 'cancelled');
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 20);
  await rejectsKind(collect(provider.stream({ model: 'claude-x', messages: USER, signal: ac2.signal })), 'cancelled');
});

test('missing key: auth error and no request', async (t) => {
  const { srv, provider } = await setup(t, () => message([]), { deps: { apiKey: null } });
  const e = await rejectsKind(provider.generate({ model: 'claude-x', messages: USER }), 'auth');
  assert.match(e.message, /ANTHROPIC_API_KEY/);
  await rejectsKind(collect(provider.stream({ model: 'claude-x', messages: USER })), 'auth');
  await rejectsKind(provider.listModels(), 'auth');
  assert.equal(srv.requests.length, 0);
});

test('listModels', async (t) => {
  const { srv, provider } = await setup(t, () => ({ json: { data: [{ id: 'claude-x', type: 'model' }, { id: 'claude-small' }], has_more: false } }));
  assert.deepEqual(await provider.listModels({}), [{ id: 'claude-x' }, { id: 'claude-small' }]);
  assert.equal(srv.requests[0].method, 'GET');
  assert.match(srv.requests[0].url, /^\/v1\/models(\?|$)/);
  assert.equal(srv.requests[0].headers['x-api-key'], KEY);
});

test('capabilities with model-level overrides', async (t) => {
  const { provider } = await setup(t, () => ({}));
  assert.deepEqual(provider.capabilities('claude-x'), {
    text: true, streaming: true, tools: 'native', structuredOutput: 'schema', sessions: false, usage: true, cancellation: true, contextWindow: 200000,
  });
  assert.equal(provider.capabilities('claude-small').tools, 'none');
  assert.equal(provider.capabilities('claude-small').structuredOutput, 'json');
  const { provider: p2 } = await setup(t, () => ({}), { cfg: { structuredOutput: 'none' } });
  assert.equal(p2.capabilities('unknown').structuredOutput, 'none');
  assert.equal(p2.billing, 'api');
  assert.equal(p2.data, 'external');
});
