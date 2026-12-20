// @ts-check
/**
 * Provider adapter contract and the shared plumbing every adapter uses (errors, HTTP with timeout
 * and cancellation, SSE and NDJSON streams). Adapters never import each other; the orchestrator
 * and the runtimes talk only to this contract.
 *
 * An adapter is created by a factory `(cfg, deps) => Provider`:
 *
 *   Provider = {
 *     name, type,
 *     billing: 'subscription' | 'api' | 'free',   // who pays and how (see docs/universal-ai.md)
 *     data: 'local' | 'external',                 // where prompts and code go
 *     capabilities(model?: string): Caps,         // static capabilities, narrowed by config
 *     generate(req: Request): Promise<Result>,
 *     stream?(req: Request): AsyncGenerator<StreamEvent>,  // ends with {type:'done', result}
 *     listModels?(opts): Promise<{id: string, contextWindow?: number}[]>,
 *   }
 *
 *   Caps = { text: true, streaming: boolean, tools: 'native' | 'none', structuredOutput: 'schema' | 'json' | 'none',
 *            sessions: boolean, usage: boolean, cancellation: true, contextWindow?: number }
 *
 *   Request = { model: string, system?: string, messages: Message[], tools?: ToolSpec[], schema?: object,
 *               maxTokens?: number, temperature?: number, signal?: AbortSignal, timeoutMs?: number, session?: string }
 *   Message = { role: 'user' | 'assistant' | 'tool', content: string,
 *               toolCalls?: ToolCall[], toolCallId?: string, name?: string }
 *   ToolSpec = { name: string, description: string, inputSchema: object }   // MCP-shaped
 *   ToolCall = { id: string, name: string, args: object }
 *   Result = { text: string, toolCalls: ToolCall[], json?: any, stopReason: 'end' | 'tool_use' | 'max_tokens' | 'other',
 *              usage: Usage, model: string, session?: string, durationMs: number }
 *   Usage = { inputTokens: number | null, outputTokens: number | null, costUsd: number | null,
 *             costBasis: 'billed' | 'list-price-equivalent' | 'estimate' | 'free' | null }
 *   (list-price-equivalent: what the subscription CLI reports; it is not billed. estimate: from configured prices.)
 */

/** @typedef {'auth' | 'permission' | 'rate_limit' | 'timeout' | 'unavailable' | 'invalid_request' | 'not_supported' | 'policy' | 'cancelled' | 'bad_response' | 'unknown'} ErrorKind */

const RETRYABLE = new Set(['rate_limit', 'timeout', 'unavailable']);
/** Kinds after which another provider may be tried (policy still decides which). */
const FALLBACK = new Set(['rate_limit', 'timeout', 'unavailable', 'auth', 'permission', 'not_supported', 'bad_response']);

export class ProviderError extends Error {
  /**
   * @param {ErrorKind} kind
   * @param {string} message never contains credentials (built from redacted text only)
   * @param {{ status?: number, retryAfterMs?: number, provider?: string }} [extra]
   */
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = extra.status;
    this.retryAfterMs = extra.retryAfterMs;
    this.provider = extra.provider;
  }
  get retryable() { return RETRYABLE.has(this.kind); }
  get fallback() { return FALLBACK.has(this.kind); }
}

/**
 * Turns any thrown value into a ProviderError (failure classification for retries and fallback).
 * @param {unknown} err @param {string} [provider] @returns {ProviderError}
 */
export function classifyError(err, provider) {
  if (err instanceof ProviderError) return err;
  const e = /** @type {any} */ (err);
  if (e?.name === 'AbortError') return new ProviderError('cancelled', 'request cancelled', { provider });
  if (e?.name === 'TimeoutError') return new ProviderError('timeout', 'request timed out', { provider });
  const code = e?.cause?.code ?? e?.code;
  if (typeof code === 'string' && /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|UND_ERR_\w+)$/.test(code)) {
    return new ProviderError('unavailable', `network error (${code})`, { provider });
  }
  if (e instanceof TypeError && /fetch failed/i.test(e.message)) return new ProviderError('unavailable', 'network error', { provider });
  return new ProviderError('unknown', redact(String(e?.message ?? e)).slice(0, 300), { provider });
}

/** @param {number} status @returns {ErrorKind} */
export function kindForStatus(status) {
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status === 404 || status === 400 || status === 422 || status === 413) return 'invalid_request';
  if (status >= 500) return 'unavailable';
  return 'unknown';
}

// --- redaction -------------------------------------------------------------------------------

const SECRET_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g,
  /\bxai-[A-Za-z0-9_-]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /("?(api[_-]?key|authorization|x-api-key|x-goog-api-key|token|secret|password)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi,
];
/** Exact secret values to scrub in addition to the shapes (the configured provider keys). */
const knownSecrets = new Set();

/** Registers a credential value so redact() removes it wherever it shows up. @param {string | undefined} value */
export function registerSecret(value) {
  if (typeof value === 'string' && value.length >= 8) knownSecrets.add(value);
}

/** Removes credentials from text before it is shown, logged or stored. @param {string} text */
export function redact(text) {
  let out = String(text);
  for (const s of knownSecrets) out = out.split(s).join('[redacted]');
  for (const re of SECRET_SHAPES) {
    out = out.replace(re, (m, ...g) => (typeof g[0] === 'string' && /[:=]\s*$/.test(g[0]) ? `${g[0]}[redacted]` : '[redacted]'));
  }
  return out;
}

// --- HTTP ------------------------------------------------------------------------------------

/**
 * A signal that fires on the caller's cancel or after timeoutMs.
 * @param {AbortSignal | undefined} signal @param {number | undefined} timeoutMs
 */
export function requestSignal(signal, timeoutMs) {
  const parts = [];
  if (signal) parts.push(signal);
  if (timeoutMs && timeoutMs > 0) parts.push(AbortSignal.timeout(timeoutMs));
  return parts.length ? AbortSignal.any(parts) : undefined;
}

/** @param {string | null} value @returns {number | undefined} */
function retryAfter(value) {
  if (!value) return undefined;
  const s = Number(value);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : Math.max(0, t - Date.now());
}

/**
 * Sends one HTTP request and returns the Response on 2xx; maps everything else to a ProviderError.
 * @param {string} provider
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: unknown, signal?: AbortSignal, timeoutMs?: number,
 *           fetch?: typeof fetch }} opts
 */
export async function httpRequest(provider, url, opts) {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const signal = requestSignal(opts.signal, opts.timeoutMs);
  /** @type {Response} */
  let res;
  try {
    res = await doFetch(url, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      headers: { ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }), ...opts.headers },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal,
      // fetch would forward x-api-key / x-goog-api-key to another host on a redirect.
      redirect: 'error',
    });
  } catch (err) {
    if (opts.signal?.aborted) throw new ProviderError('cancelled', 'request cancelled', { provider });
    if (signal?.aborted) throw new ProviderError('timeout', `no answer within ${opts.timeoutMs} ms`, { provider });
    throw classifyError(err, provider);
  }
  if (res.ok) return res;
  let text = '';
  try { text = await res.text(); } catch { /* body unreadable: status is enough */ }
  const detail = redact(text.replace(/\s+/g, ' ')).slice(0, 300);
  throw new ProviderError(kindForStatus(res.status), `HTTP ${res.status}${detail ? `: ${detail}` : ''}`, {
    status: res.status, retryAfterMs: retryAfter(res.headers.get('retry-after')), provider,
  });
}

/** @param {string} provider @param {string} url @param {Parameters<typeof httpRequest>[2]} opts */
export async function httpJson(provider, url, opts) {
  const res = await httpRequest(provider, url, opts);
  try {
    return await res.json();
  } catch {
    throw new ProviderError('bad_response', 'answer is not valid JSON', { provider });
  }
}

/** Decoded text lines of a streamed body. @param {ReadableStream<Uint8Array> | null} body */
async function* lines(body) {
  if (!body) return;
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (body))) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      yield buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
    }
  }
  buf += decoder.decode();
  if (buf) yield buf.replace(/\r$/, '');
}

/** Server-sent events: yields {event, data} per event. @param {Response} res */
export async function* readSSE(res) {
  let event = 'message';
  /** @type {string[]} */
  let data = [];
  for await (const line of lines(res.body)) {
    if (line === '') {
      if (data.length) yield { event, data: data.join('\n') };
      event = 'message';
      data = [];
    } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    else if (line.startsWith('event:')) event = line.slice(6).trim();
  }
  if (data.length) yield { event, data: data.join('\n') };
}

/** Newline-delimited JSON objects. @param {Response} res @param {string} provider */
export async function* readNDJSON(res, provider) {
  for await (const line of lines(res.body)) {
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch { throw new ProviderError('bad_response', 'stream line is not JSON', { provider }); }
  }
}

/** @param {string} text @param {string} provider */
export function parseJsonText(text, provider) {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(trimmed); } catch {
    throw new ProviderError('bad_response', 'structured output is not valid JSON', { provider });
  }
}

/** @param {number | null | undefined} n */
export const tokens = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : null);

/**
 * Cost estimate from configured prices (USD per million tokens). Labeled 'estimate'; null when
 * no price is configured, never invented.
 * @param {{inputTokens: number | null, outputTokens: number | null}} usage
 * @param {{ input?: number, output?: number } | undefined} price
 */
export function estimateCost(usage, price) {
  if (!price || typeof price.input !== 'number' || typeof price.output !== 'number') return null;
  if (usage.inputTokens === null || usage.outputTokens === null) return null;
  return (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1e6;
}

/**
 * Collects a stream into a Result (used by generate() of adapters that only stream, and by tests).
 * @param {AsyncGenerator<any>} gen
 */
export async function collect(gen) {
  for await (const ev of gen) if (ev.type === 'done') return ev.result;
  throw new ProviderError('bad_response', 'stream ended without a result');
}

/** Fallback stream for adapters without native streaming: one text event, then done. @param {(req: any) => Promise<any>} generate @param {any} req */
export async function* streamFromGenerate(generate, req) {
  const result = await generate(req);
  if (result.text) yield { type: 'text', text: result.text };
  for (const call of result.toolCalls) yield { type: 'tool_call', call };
  yield { type: 'done', result };
}
