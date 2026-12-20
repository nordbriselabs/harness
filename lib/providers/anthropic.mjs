// @ts-check
/**
 * Adapter for the Anthropic Messages API (billed per token, unlike the Claude subscription CLI).
 * The key goes only into the x-api-key header. Structured output forces a `respond` tool whose
 * input is the answer.
 */
import {
  ProviderError, classifyError, estimateCost, httpJson, httpRequest, parseJsonText, readSSE, redact, registerSecret, tokens,
} from './base.mjs';

/**
 * @typedef {{ id: string, tier?: string, contextWindow?: number, price?: { input: number, output: number },
 *             tools?: boolean, structuredOutput?: 'schema' | 'json' | 'none' }} ModelCfg
 * @typedef {{ type: string, enabled?: boolean, billing: string, data: string, baseUrl: string, apiKeyEnv?: string,
 *             structuredOutput?: 'schema' | 'json' | 'none', headers?: Record<string, string>, timeoutMs?: number,
 *             models?: ModelCfg[] }} ProviderCfg
 * @typedef {{ apiKey: string | null, fetch?: typeof fetch, timeoutMs?: number }} Deps
 * @typedef {{ id: string, name: string, args: object }} ToolCall
 */

const API_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 8192;
const RESPOND = 'respond';

/** @param {object} schema */
const jsonInstruction = (schema) => `Answer with one JSON object that matches this JSON Schema: ${JSON.stringify(schema)}`;

/** @param {string} reason @returns {'end' | 'tool_use' | 'max_tokens' | 'other'} */
function stopReason(reason) {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'end';
  if (reason === 'tool_use') return 'tool_use';
  if (reason === 'max_tokens') return 'max_tokens';
  return 'other';
}

/** @param {unknown} v @param {string} provider @returns {object} */
function asArgs(v, provider) {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new ProviderError('bad_response', 'tool input is not an object', { provider });
  return v;
}

/** @param {string} raw @param {string} provider */
function parsePartialJson(raw, provider) {
  if (!raw.trim()) return {};
  let v;
  try { v = JSON.parse(raw); } catch { throw new ProviderError('bad_response', 'tool input is not valid JSON', { provider }); }
  return asArgs(v, provider);
}

/** Messages in Anthropic shape; consecutive tool results become one user turn. @param {any[]} messages */
function toMessages(messages) {
  /** @type {any[]} */
  const out = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content };
      const last = out.at(-1);
      if (last?.role === 'user' && Array.isArray(last.content) && last.content.every((/** @type {any} */ b) => b.type === 'tool_result')) last.content.push(block);
      else out.push({ role: 'user', content: [block] });
    } else if (m.role === 'assistant') {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const c of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} });
      out.push({ role: 'assistant', content: blocks });
    } else out.push({ role: 'user', content: m.content });
  }
  return out;
}

/** @param {any} data @param {string} provider */
function streamError(data, provider) {
  const type = data?.error?.type;
  const kind = type === 'overloaded_error' ? 'unavailable' : type === 'rate_limit_error' ? 'rate_limit' : 'unknown';
  return new ProviderError(kind, redact(`stream error: ${type ?? 'unknown'}: ${String(data?.error?.message ?? '')}`).slice(0, 300), { provider });
}

/** @param {string} name @param {ProviderCfg} cfg @param {Deps} deps */
export function createAnthropic(name, cfg, deps) {
  const baseUrl = cfg.baseUrl.replace(/\/+$/, '');
  if (deps.apiKey) registerSecret(deps.apiKey);
  /** @param {string} id */
  const modelCfg = (id) => (cfg.models ?? []).find((m) => m.id === id);

  /** @param {string} [model] */
  function capabilities(model) {
    const m = model ? modelCfg(model) : undefined;
    return {
      text: /** @type {const} */ (true), streaming: true,
      tools: m?.tools === false ? /** @type {const} */ ('none') : /** @type {const} */ ('native'),
      structuredOutput: m?.structuredOutput ?? cfg.structuredOutput ?? 'schema',
      sessions: false, usage: true, cancellation: /** @type {const} */ (true),
      ...(m?.contextWindow ? { contextWindow: m.contextWindow } : {}),
    };
  }

  function headers() {
    if (!deps.apiKey) throw new ProviderError('auth', `no API key: set ${cfg.apiKeyEnv}`, { provider: name });
    return { ...cfg.headers, 'x-api-key': deps.apiKey, 'anthropic-version': API_VERSION };
  }

  /** @param {any} req @returns {'schema' | 'json' | null} */
  function schemaMode(req) {
    if (!req.schema) return null;
    const mode = capabilities(req.model).structuredOutput;
    if (mode === 'none') throw new ProviderError('not_supported', `${req.model} has no structured output`, { provider: name });
    if (mode === 'schema' && req.tools?.length) throw new ProviderError('not_supported', 'schema and tools in one request', { provider: name });
    return mode;
  }

  /** @param {any} req @param {boolean} stream */
  function buildBody(req, stream) {
    if (req.tools?.length && capabilities(req.model).tools === 'none') throw new ProviderError('not_supported', `${req.model} has no tool calling`, { provider: name });
    const mode = schemaMode(req);
    /** @type {Record<string, unknown>} */
    const body = { model: req.model, max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS, messages: toMessages(req.messages) };
    const system = [req.system, mode === 'json' ? jsonInstruction(req.schema) : null].filter(Boolean).join('\n\n');
    if (system) body.system = system;
    if (req.tools?.length) {
      body.tools = req.tools.map((/** @type {any} */ t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
    }
    if (mode === 'schema') {
      body.tools = [{ name: RESPOND, description: 'Return the answer', input_schema: req.schema }];
      body.tool_choice = { type: 'tool', name: RESPOND };
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (stream) body.stream = true;
    return body;
  }

  /** @param {any} req */
  const httpOpts = (req) => ({
    headers: headers(), signal: req.signal, timeoutMs: req.timeoutMs ?? deps.timeoutMs ?? cfg.timeoutMs, fetch: deps.fetch,
  });

  /**
   * @param {any} req @param {string} text @param {ToolCall[]} calls @param {string} reason
   * @param {{ input: unknown, output: unknown }} raw @param {number} started
   */
  function result(req, text, calls, reason, raw, started) {
    const u = { inputTokens: tokens(/** @type {any} */ (raw.input)), outputTokens: tokens(/** @type {any} */ (raw.output)) };
    const costUsd = estimateCost(u, modelCfg(req.model)?.price);
    const usage = { ...u, costUsd, costBasis: costUsd === null ? null : 'estimate' };
    const base = { model: req.model, usage, durationMs: Date.now() - started };
    const mode = req.schema ? capabilities(req.model).structuredOutput : null;
    if (mode === 'schema') {
      const respond = calls.find((c) => c.name === RESPOND);
      if (!respond) {
        if (stopReason(reason) === 'max_tokens') return { ...base, text, toolCalls: [], stopReason: 'max_tokens' };
        throw new ProviderError('bad_response', 'answer has no structured result', { provider: name });
      }
      return { ...base, text: JSON.stringify(respond.args), toolCalls: [], json: respond.args, stopReason: 'end' };
    }
    /** @type {any} */
    const r = { ...base, text, toolCalls: calls, stopReason: stopReason(reason) };
    if (mode === 'json' && !calls.length) r.json = parseJsonText(text, name);
    return r;
  }

  /** @param {any} req */
  async function generate(req) {
    const started = Date.now();
    const body = buildBody(req, false);
    const data = await httpJson(name, `${baseUrl}/v1/messages`, { ...httpOpts(req), body });
    if (!Array.isArray(data?.content)) throw new ProviderError('bad_response', 'answer has no content', { provider: name });
    let text = '';
    /** @type {ToolCall[]} */
    const calls = [];
    for (const b of data.content) {
      if (b.type === 'text') text += b.text ?? '';
      else if (b.type === 'tool_use') calls.push({ id: b.id, name: b.name, args: asArgs(b.input, name) });
    }
    return result(req, text, calls, data.stop_reason, { input: data.usage?.input_tokens, output: data.usage?.output_tokens }, started);
  }

  /** @param {any} req */
  async function* stream(req) {
    const started = Date.now();
    const body = buildBody(req, true);
    const structured = Boolean(req.schema) && capabilities(req.model).structuredOutput === 'schema';
    try {
      const res = await httpRequest(name, `${baseUrl}/v1/messages`, { ...httpOpts(req), body });
      let text = '';
      let reason = '';
      const usage = { input: /** @type {unknown} */ (undefined), output: /** @type {unknown} */ (undefined) };
      /** @type {Map<number, { type: string, id?: string, name?: string, json: string }>} */
      const blocks = new Map();
      for await (const ev of readSSE(res)) {
        let data;
        try { data = JSON.parse(ev.data); } catch { throw new ProviderError('bad_response', 'stream event is not JSON', { provider: name }); }
        const type = data?.type ?? ev.event;
        if (type === 'error') throw streamError(data, name);
        if (type === 'message_start') usage.input = data.message?.usage?.input_tokens;
        else if (type === 'content_block_start') {
          const b = data.content_block ?? {};
          blocks.set(data.index, { type: b.type, id: b.id, name: b.name, json: '' });
          if (b.type === 'text' && b.text) { text += b.text; yield { type: 'text', text: b.text }; }
        } else if (type === 'content_block_delta') {
          const d = data.delta ?? {};
          if (d.type === 'text_delta' && d.text) { text += d.text; yield { type: 'text', text: d.text }; }
          else if (d.type === 'input_json_delta') {
            const b = blocks.get(data.index);
            if (b) b.json += d.partial_json ?? '';
          }
        } else if (type === 'message_delta') {
          if (data.delta?.stop_reason) reason = data.delta.stop_reason;
          if (data.usage?.output_tokens !== undefined) usage.output = data.usage.output_tokens;
          if (data.usage?.input_tokens !== undefined && data.usage.input_tokens !== null) usage.input = data.usage.input_tokens;
        } else if (type === 'message_stop') break;
      }
      const calls = [...blocks.entries()].sort((a, b) => a[0] - b[0]).filter(([, b]) => b.type === 'tool_use')
        .map(([, b]) => ({ id: b.id ?? '', name: b.name ?? '', args: parsePartialJson(b.json, name) }));
      const r = result(req, text, calls, reason, usage, started);
      if (structured && r.text) yield { type: 'text', text: r.text };
      for (const call of r.toolCalls) yield { type: 'tool_call', call };
      yield { type: 'done', result: r };
    } catch (err) {
      if (req.signal?.aborted) throw new ProviderError('cancelled', 'request cancelled', { provider: name });
      throw classifyError(err, name);
    }
  }

  /** @param {{ signal?: AbortSignal }} [opts] */
  async function listModels(opts = {}) {
    const data = await httpJson(name, `${baseUrl}/v1/models?limit=1000`, {
      headers: headers(), signal: opts.signal, timeoutMs: deps.timeoutMs ?? cfg.timeoutMs, fetch: deps.fetch,
    });
    if (!Array.isArray(data?.data)) throw new ProviderError('bad_response', 'model list has no data', { provider: name });
    return data.data.filter((/** @type {any} */ m) => typeof m?.id === 'string').map((/** @type {any} */ m) => ({ id: m.id }));
  }

  return { name, type: cfg.type, billing: cfg.billing, data: cfg.data, capabilities, generate, stream, listModels };
}
