import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure, runGraph, withFallback, withRetry } from './engine.mjs';
import { ProviderError } from './providers/base.mjs';

const noSleep = async () => {};

test('withRetry retries transient failures with backoff and honours retry-after', async () => {
  const waits = [];
  let n = 0;
  const v = await withRetry(async () => { n += 1; if (n === 1) throw new ProviderError('rate_limit', 'x', { retryAfterMs: 1500 }); if (n === 2) throw new ProviderError('unavailable', 'y'); return 'ok'; },
    { maxRetries: 2, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(v, 'ok');
  assert.deepEqual(waits, [1500, 2000]);
});

test('withRetry never retries permanent failures', async () => {
  let n = 0;
  await assert.rejects(withRetry(async () => { n += 1; throw new ProviderError('auth', 'bad key'); }, { maxRetries: 3, sleep: noSleep }), { kind: 'auth' });
  assert.equal(n, 1);
});

test('withFallback moves on for availability problems but stops at a policy refusal', async () => {
  const r = await withFallback(['a', 'b'], async (c) => { if (c === 'a') throw new ProviderError('unavailable', 'down'); return c; }, { maxRetries: 1, sleep: noSleep });
  assert.deepEqual(r, { value: 'b', candidate: 'b', index: 1 });
  const tried = [];
  await assert.rejects(withFallback(['a', 'b'], async (c) => { tried.push(c); throw new ProviderError('policy', 'no'); }, { maxRetries: 0 }), { kind: 'policy' });
  assert.deepEqual(tried, ['a']);
});

test('classifyFailure maps network errors and timeouts', () => {
  assert.equal(classifyFailure(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })).kind, 'unavailable');
  assert.equal(classifyFailure(new DOMException('t', 'TimeoutError')).retryable, true);
  assert.equal(classifyFailure(new DOMException('a', 'AbortError')).kind, 'cancelled');
});

test('runGraph runs independent tasks in parallel (max 3), respects deps and skips dependents of failures', async () => {
  let live = 0; let peak = 0; const order = [];
  const tasks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e', deps: ['a', 'b'] }, { id: 'f', deps: ['bad'] }, { id: 'bad' }, { id: 'g', deps: ['f'] }];
  const res = await runGraph(tasks, async (t) => {
    live += 1; peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 10));
    live -= 1; order.push(t.id);
    if (t.id === 'bad') throw new Error('boom');
    return t.id;
  }, { maxParallel: 5 });
  assert.equal(peak, 3, 'capped at 3 even when asked for more');
  assert.ok(order.indexOf('e') > order.indexOf('a') && order.indexOf('e') > order.indexOf('b'));
  assert.equal(res.get('bad').status, 'failed');
  assert.equal(res.get('f').status, 'skipped');
  assert.equal(res.get('g').status, 'skipped');
  assert.equal(res.get('e').status, 'ok');
  assert.equal(res.size, tasks.length);
});

test('runGraph rejects cycles, unknown deps and handles the empty list', async () => {
  await assert.rejects(runGraph([{ id: 'a', deps: ['b'] }, { id: 'b', deps: ['a'] }], async () => 1), /cycle/);
  await assert.rejects(runGraph([{ id: 'a', deps: ['x'] }], async () => 1), /unknown task/);
  assert.equal((await runGraph([], async () => 1)).size, 0);
});

test('runGraph: a dependency listed twice is not a cycle', async () => {
  const r = await runGraph([{ id: 'a' }, { id: 'b', deps: ['a', 'a'] }], async (t) => t.id);
  assert.deepEqual([r.get('a')?.status, r.get('b')?.status], ['ok', 'ok']);
});
