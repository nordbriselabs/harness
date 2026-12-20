import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOllama } from './ollama.mjs';
import { ProviderError, collect } from './base.mjs';
import { startMockServer } from '../testing/http-mock.mjs';

const TOOL = { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } };
const SCHEMA = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
const USER = [{ role: 'user', content: 'hi' }];

async function setup(t, handler, { cfg = {}, deps = {} } = {}) {
  const srv = await startMockServer(handler);
  t.after(() => srv.close());
  const provider = createOllama('ollama', {
    type: 'ollama', enabled: true, billing: 'free', data: 'local', baseUrl: srv.url,
    models: [{ id: 'qwen3:8b', tier: 'balanced', contextWindow: 32768 }, { id: 'tiny', tier: 'fast', tools: false, structuredOutput: 'json' }],
    ...cfg,
  }, { apiKey: null, ...deps });
  return { srv, provider };
}

const chat = (message, extra = {}) => ({
  json: { model: 'qwen3:8b', message: { role: 'assistant', content: '', ...message }, done: true, done_reason: 'stop', prompt_eval_count: 11, eval_count: 6, ...extra },
});

async function rejectsKind(p, kind) {
  const err = await p.then(() => null, (e) => e);
  assert.ok(err instanceof ProviderError, `expected ProviderError, got ${err}`);
  assert.equal(err.kind, kind, err.message);
  return err;
}

test('request shape: path, no auth, message and tool conversion', async (t) => {
  const { srv, provider } = await setup(t, () => chat({ content: 'ok' }));
  await provider.generate({
    model: 'qwen3:8b', system: 'Be brief.', maxTokens: 32, temperature: 0.1, tools: [TOOL],
    messages: [
      { role: 'user', content: 'read a' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a' } }] },
      { role: 'tool', toolCallId: 'c1', content: 'A' },
    ],
  });
  const r = srv.requests[0];
  assert.equal(r.method, 'POST');
  assert.equal(r.url, '/api/chat');
  assert.equal(r.headers.authorization, undefined);
  assert.deepEqual(r.body, {
    model: 'qwen3:8b', stream: false,
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'read a' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a' } } }] },
      { role: 'tool', content: 'A', tool_name: 'read_file' },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: TOOL.inputSchema } }],
    options: { num_predict: 32, temperature: 0.1 },
  });
});

test('plain text result with free usage and stop reasons', async (t) => {
  let reason = 'stop';
  const { srv, provider } = await setup(t, () => chat({ content: 'Hello' }, { done_reason: reason }));
  const r = await provider.generate({ model: 'qwen3:8b', messages: USER });
  assert.equal(srv.requests[0].body.options, undefined);
  assert.equal(r.text, 'Hello');
  assert.equal(r.stopReason, 'end');
  assert.equal(r.model, 'qwen3:8b');
  assert.ok(r.durationMs >= 0);
  assert.deepEqual(r.usage, { inputTokens: 11, outputTokens: 6, costUsd: 0, costBasis: 'free' });
  reason = 'length';
  assert.equal((await provider.generate({ model: 'qwen3:8b', messages: USER })).stopReason, 'max_tokens');
  reason = 'unload';
  assert.equal((await provider.generate({ model: 'qwen3:8b', messages: USER })).stopReason, 'other');
});

test('tool calls with object or string arguments', async (t) => {
  const { provider } = await setup(t, () => chat({ tool_calls: [
    { function: { name: 'read_file', arguments: { path: 'x' } } },
    { function: { name: 'read_file', arguments: '{"path":"y"}' } },
  ] }));
  const r = await provider.generate({ model: 'qwen3:8b', tools: [TOOL], messages: USER });
  assert.equal(r.stopReason, 'tool_use');
  assert.deepEqual(r.toolCalls, [
    { id: 'call_0', name: 'read_file', args: { path: 'x' } },
    { id: 'call_1', name: 'read_file', args: { path: 'y' } },
  ]);
});

test('unparseable tool arguments are a bad response', async (t) => {
  const { provider } = await setup(t, () => chat({ tool_calls: [{ function: { name: 'read_file', arguments: '{"p' } }] }));
  await rejectsKind(provider.generate({ model: 'qwen3:8b', tools: [TOOL], messages: USER }), 'bad_response');
});

test('structured output: schema as format, or json format with instruction', async (t) => {
  const { srv, provider } = await setup(t, () => chat({ content: '{"ok":true}' }));
  const r = await provider.generate({ model: 'qwen3:8b', schema: SCHEMA, messages: USER });
  assert.deepEqual(r.json, { ok: true });
  assert.deepEqual(srv.requests[0].body.format, SCHEMA);
  await provider.generate({ model: 'tiny', schema: SCHEMA, messages: USER });
  assert.equal(srv.requests[1].body.format, 'json');
  assert.match(srv.requests[1].body.messages[0].content, /^Answer with one JSON object that matches this JSON Schema: /);
});

test('tools on a model without tools are not supported; no request sent', async (t) => {
  const { srv, provider } = await setup(t, () => chat({}));
  await rejectsKind(provider.generate({ model: 'tiny', tools: [TOOL], messages: USER }), 'not_supported');
  assert.equal(srv.requests.length, 0);
});

test('streaming: NDJSON text deltas, tool call, final counts', async (t) => {
  const { srv, provider } = await setup(t, () => ({
    ndjson: [
      { message: { role: 'assistant', content: 'Hel' }, done: false },
      { message: { role: 'assistant', content: 'lo' }, done: false },
      { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'q' } } }] }, done: false },
      { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 4, eval_count: 9 },
    ],
  }));
  const events = [];
  for await (const e of provider.stream({ model: 'qwen3:8b', tools: [TOOL], messages: USER })) events.push(e);
  assert.equal(srv.requests[0].body.stream, true);
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'Hello');
  assert.deepEqual(events.filter((e) => e.type === 'tool_call').map((e) => e.call), [{ id: 'call_0', name: 'read_file', args: { path: 'q' } }]);
  const done = events.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.result.stopReason, 'tool_use');
  assert.deepEqual(done.result.usage, { inputTokens: 4, outputTokens: 9, costUsd: 0, costBasis: 'free' });
});

test('streaming structured output and in-stream error', async (t) => {
  let fail = false;
  const { provider } = await setup(t, () => ({
    ndjson: fail
      ? [{ message: { content: 'x' }, done: false }, { error: 'model runner crashed' }]
      : [{ message: { content: '{"ok":' }, done: false }, { message: { content: 'false}' }, done: true, done_reason: 'stop' }],
  }));
  const r = await collect(provider.stream({ model: 'qwen3:8b', schema: SCHEMA, messages: USER }));
  assert.deepEqual(r.json, { ok: false });
  fail = true;
  await rejectsKind(collect(provider.stream({ model: 'qwen3:8b', messages: USER })), 'unknown');
});

test('HTTP errors map to kinds', async (t) => {
  let status = 401;
  const { provider } = await setup(t, () => (status === 429 ? { status, headers: { 'retry-after': '2' }, json: { error: 'busy' } } : { status, json: { error: 'x' } }));
  await rejectsKind(provider.generate({ model: 'qwen3:8b', messages: USER }), 'auth');
  status = 429;
  const e = await rejectsKind(provider.generate({ model: 'qwen3:8b', messages: USER }), 'rate_limit');
  assert.equal(e.retryable, true);
  assert.equal(e.retryAfterMs, 2000);
  status = 500;
  await rejectsKind(provider.generate({ model: 'qwen3:8b', messages: USER }), 'unavailable');
  status = 404;
  await rejectsKind(collect(provider.stream({ model: 'missing', messages: USER })), 'invalid_request');
});

test('a server that is not running is unavailable', async (t) => {
  const { srv, provider } = await setup(t, () => chat({}));
  await srv.close();
  await rejectsKind(provider.generate({ model: 'qwen3:8b', messages: USER }), 'unavailable');
});

test('secrets in an error body are redacted', async (t) => {
  const secret = 'sk-proxyTESTabcdefghijklmnopqrstuv';
  const { provider } = await setup(t, () => ({ status: 502, text: `upstream rejected ${secret}` }));
  const e = await rejectsKind(provider.generate({ model: 'qwen3:8b', messages: USER }), 'unavailable');
  assert.ok(!e.message.includes(secret), e.message);
});

test('timeout and cancellation', async (t) => {
  const { provider } = await setup(t, () => ({ delayMs: 400, ...chat({ content: 'late' }) }));
  await rejectsKind(provider.generate({ model: 'qwen3:8b', messages: USER, timeoutMs: 50 }), 'timeout');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 20);
  await rejectsKind(provider.generate({ model: 'qwen3:8b', messages: USER, signal: ac.signal }), 'cancelled');
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 20);
  await rejectsKind(collect(provider.stream({ model: 'qwen3:8b', messages: USER, signal: ac2.signal })), 'cancelled');
});

test('listModels', async (t) => {
  const { srv, provider } = await setup(t, () => ({ json: { models: [{ name: 'qwen3:8b', size: 1 }, { name: 'llama3.2:3b' }] } }));
  assert.deepEqual(await provider.listModels({}), [{ id: 'qwen3:8b' }, { id: 'llama3.2:3b' }]);
  assert.equal(srv.requests[0].method, 'GET');
  assert.equal(srv.requests[0].url, '/api/tags');
});

test('capabilities with model-level overrides', async (t) => {
  const { provider } = await setup(t, () => ({}));
  assert.equal(provider.billing, 'free');
  assert.equal(provider.data, 'local');
  assert.deepEqual(provider.capabilities('qwen3:8b'), {
    text: true, streaming: true, tools: 'native', structuredOutput: 'schema', sessions: false, usage: true, cancellation: true, contextWindow: 32768,
  });
  assert.equal(provider.capabilities('tiny').tools, 'none');
  assert.equal(provider.capabilities('tiny').structuredOutput, 'json');
});

test('"does not support tools" from Ollama is not_supported (a fallback) and the model is then used without tools', async (t) => {
  const { provider } = await setup(t, () => ({ status: 400, json: { error: 'registry.ollama.ai/library/gemma:2b does not support tools' } }));
  assert.equal(provider.capabilities('gemma').tools, 'native');
  await rejectsKind(provider.generate({ model: 'gemma', tools: [TOOL], messages: USER }), 'not_supported');
  assert.equal(provider.capabilities('gemma').tools, 'none');
});
