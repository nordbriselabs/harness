// @ts-check
/**
 * Fast execution engine: failure classification, retries with backoff, provider fallback and
 * dependency-aware parallel execution. Parallelism is capped by harness.maxParallelIssues (3).
 */
import { classifyError } from './providers/base.mjs';

/** @param {number} ms */
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Failure classification: what went wrong and what to do about it.
 * @param {unknown} err
 */
export function classifyFailure(err) {
  const e = classifyError(err);
  return { kind: e.kind, retryable: e.retryable, fallback: e.fallback, message: e.message };
}

/**
 * Runs fn; on a retryable failure (rate limit, timeout, unavailable) waits and tries again,
 * at most maxRetries times. Permanent failures (auth, policy, invalid request) are not retried.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ maxRetries: number, sleep?: (ms: number) => Promise<void>, onRetry?: (info: { attempt: number, kind: string, waitMs: number }) => void, signal?: AbortSignal }} opts
 * @returns {Promise<T>}
 */
export async function withRetry(fn, opts) {
  const sleep = opts.sleep ?? realSleep;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const e = classifyError(err);
      if (!e.retryable || attempt >= opts.maxRetries || opts.signal?.aborted) throw e;
      const waitMs = Math.min(30_000, e.retryAfterMs ?? 1000 * 2 ** attempt);
      opts.onRetry?.({ attempt: attempt + 1, kind: e.kind, waitMs });
      await sleep(waitMs);
    }
  }
}

/**
 * Tries the candidates in order (each with retries). Moves to the next candidate only for
 * failures where another provider can help (availability, auth, capability), never for a
 * policy refusal or a cancel. The candidate list comes from the router and is policy-checked.
 * @template C, T
 * @param {C[]} candidates
 * @param {(c: C) => Promise<T>} call
 * @param {{ maxRetries: number, sleep?: (ms: number) => Promise<void>, onAttempt?: (info: any) => void, signal?: AbortSignal }} opts
 * @returns {Promise<{ value: T, candidate: C, index: number }>}
 */
export async function withFallback(candidates, call, opts) {
  /** @type {unknown} */
  let last = new Error('no candidates');
  for (let i = 0; i < candidates.length; i += 1) {
    try {
      const value = await withRetry(() => call(candidates[i]), {
        maxRetries: opts.maxRetries, sleep: opts.sleep, signal: opts.signal,
        onRetry: (r) => opts.onAttempt?.({ index: i, retry: r }),
      });
      return { value, candidate: candidates[i], index: i };
    } catch (err) {
      const e = classifyError(err);
      last = e;
      opts.onAttempt?.({ index: i, failed: e.kind });
      if (!e.fallback || opts.signal?.aborted) throw e;
    }
  }
  throw last;
}

/**
 * Dependency-aware parallel execution. Tasks run as soon as their dependencies succeeded, at
 * most maxParallel at once. A failed task skips everything that depends on it.
 * @template T
 * @param {{ id: string, deps?: string[] }[]} tasks
 * @param {(task: { id: string, deps?: string[] }) => Promise<T>} run
 * @param {{ maxParallel?: number }} [opts]
 * @returns {Promise<Map<string, { status: 'ok' | 'failed' | 'skipped', value?: T, error?: string }>>}
 */
export async function runGraph(tasks, run, opts = {}) {
  const maxParallel = Math.max(1, Math.min(opts.maxParallel ?? 3, 3));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  if (byId.size !== tasks.length) throw new Error('task ids must be unique');
  for (const t of tasks) for (const d of t.deps ?? []) if (!byId.has(d)) throw new Error(`task ${t.id} depends on unknown task ${d}`);
  // Cycle check (Kahn).
  const indeg = new Map(tasks.map((t) => [t.id, new Set(t.deps ?? []).size]));
  const queue = tasks.filter((t) => !(t.deps ?? []).length).map((t) => t.id);
  let seen = 0;
  while (queue.length) {
    const id = /** @type {string} */ (queue.shift());
    seen += 1;
    for (const t of tasks) if ((t.deps ?? []).includes(id)) { indeg.set(t.id, /** @type {number} */ (indeg.get(t.id)) - 1); if (indeg.get(t.id) === 0) queue.push(t.id); }
  }
  if (seen !== tasks.length) throw new Error('task dependencies contain a cycle');

  /** @type {Map<string, { status: 'ok' | 'failed' | 'skipped', value?: T, error?: string }>} */
  const results = new Map();
  const running = new Set();
  return new Promise((resolve) => {
    const pump = () => {
      let changed = true;
      while (changed) {
        changed = false;
        for (const t of tasks) {
          if (results.has(t.id) || running.has(t.id)) continue;
          const deps = t.deps ?? [];
          const bad = deps.filter((d) => results.has(d) && results.get(d)?.status !== 'ok');
          if (bad.length) { results.set(t.id, { status: 'skipped', error: `dependency failed: ${bad.join(', ')}` }); changed = true; continue; }
          if (!deps.every((d) => results.get(d)?.status === 'ok') || running.size >= maxParallel) continue;
          running.add(t.id);
          Promise.resolve().then(() => run(t)).then(
            (value) => { results.set(t.id, { status: 'ok', value }); },
            (err) => { results.set(t.id, { status: 'failed', error: err instanceof Error ? err.message : String(err) }); },
          ).finally(() => { running.delete(t.id); pump(); });
        }
      }
      if (results.size === tasks.length) resolve(results);
    };
    pump();
  });
}
