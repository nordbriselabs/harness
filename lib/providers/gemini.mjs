// @ts-check
/**
 * Adapter for the Google Gemini API (generateContent). The key goes only into the
 * x-goog-api-key header, never into the URL (`?key=` would end up in logs and proxies).
 */
import { randomUUID } from 'node:crypto';
import {
  ProviderError, classifyError, estimateCost, httpJson, httpRequest, kindForStatus, parseJsonText, readSSE, redact,
  registerSecret, tokens,
} from './base.mjs';

/**
 * @typedef {{ id: string, tier?: string, contextWindow?: number, price?: { input: number, output: number },
 *             tools?: boolean, structuredOutput?: 'schema' | 'json' | 'none' }} ModelCfg
 * @typedef {{ type: string, enabled?: boolean, billing: string, data: string, baseUrl: string, apiKeyEnv?: string,
 *             structuredOutput?: 'schema' | 'json' | 'none', headers?: Record<string, string>, timeoutMs?: number,
 *             models?: ModelCfg[] }} ProviderCfg
 * @typedef {{ apiKey: string | null, fetch?: typeof fetch, timeoutMs?: number }} Deps
 * @typedef {{ id: string, name: string, args: object, thoughtSignature?: string }} ToolCall
 */

const MAX_MODEL_PAGES = 10;

/** @param {object} schema */
const jsonInstruction = (schema) => `Answer with one JSON object that matches this JSON Schema: ${JSON.stringify(schema)}`;

/** @param {string} model */
const modelPath = (model) => encodeURIComponent(model.replace(/^models\//, ''));

/**
 * JSON Schema without the keys Gemini's responseSchema rejects ($schema, additionalProperties).
 * Property names under `properties` are kept even if they are called like a stripped key.
 * @param {unknown} v @returns {unknown}
 */
export function stripSchema(v) {
  if (Array.isArray(v)) return v.map(stripSchema);
  if (!v || typeof v !== 'object') return v;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (k === '$schema' || k === 'additionalProperties') continue;
    if (k === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      out[k] = Object.fromEntries(Object.entries(val).map(([p, s]) => [p, stripSchema(s)]));
    } else out[k] = stripSchema(val);
  }
  return out;
}

/** @param {string | undefined} reason @param {boolean} calls @returns {'end' | 'tool_use' | 'max_tokens' | 'other'} */
function stopReason(reason, calls) {
  if (reason === 'STOP' || (!reason && calls)) return calls ? 'tool_use' : 'end';
  if (reason === 'MAX_TOKENS') return 'max_tokens';
  return 'other';
}

/** @param {unknown} v @param {string} provider @returns {object} */
function asArgs(v, provider) {
  let out = v;
  if (typeof v === 'string') {
    try { out = JSON.parse(v); } catch { throw new ProviderError('bad_response', 'function call args are not valid JSON', { provider }); }
  }
  if (out === undefined || out === null) return {};
  if (typeof out !== 'object' || Array.isArray(out)) throw new ProviderError('bad_response', 'function call args are not an object', { provider });
  return out;
}

/** Gemini contents; consecutive tool results become one user turn. @param {any[]} messages */
function toContents(messages) {
  /** @type {Map<string, string>} */
  const callNames = new Map();
  /** @type {any[]} */
  const out = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      const part = { functionResponse: { name: m.name ?? callNames.get(m.toolCallId) ?? '', response: { content: m.content } } };
      const last = out.at(-1);
      if (last?.role === 'user' && last.parts.every((/** @type {any} */ p) => p.functionResponse)) last.parts.push(part);
      else out.push({ role: 'user', parts: [part] });
    } else if (m.role === 'assistant') {
      const parts = [];
      if (m.content) parts.push({ text: m.content });
      for (const c of m.toolCalls ?? []) {
        callNames.set(c.id, c.name);
        parts.push({ functionCall: { name: c.name, args: c.args ?? {} }, ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}) });
      }
      out.push({ role: 'model', parts });
    } else out.push({ role: 'user', parts: [{ text: m.content }] });
  }
  return out;
}

/** @param {string} name @param {ProviderCfg} cfg @param {Deps} deps */
export function createGemini(name, cfg, deps) {
  const baseUrl = cfg.baseUrl.replace(/\/+$/, '');
  if (deps.apiKey) registerSecret(deps.apiKey);
  /** @param {string} id */
  const modelCfg = (id) => (cfg.models ?? []).find((m) => m.id === id || m.id === id.replace(/^models\//, ''));

  /** @param {string} [model] */
  function capabilities(model) {
    const m = model ? modelCfg(model) : undefined;
    return {
      text: /** @type {const} */ (true), streaming: true,
      tools: m?.tools === false ? /** @type {const} */ ('none') : /** @type {const} */ ('native'),
      structuredOutput: m?.structuredOutput ?? cfg.structuredOutput ?? 'json',
      sessions: false, usage: true, cancellation: /** @type {const} */ (true),
      ...(m?.contextWindow ? { contextWindow: m.contextWindow } : {}),
    };
  }

  function headers() {
    if (!deps.apiKey) throw new ProviderError('auth', `no API key: set ${cfg.apiKeyEnv}`, { provider: name });
    return { ...cfg.headers, 'x-goog-api-key': deps.apiKey };
  }

  /** Gemini answers an invalid key with 400 API_KEY_INVALID; that is an auth failure. @param {unknown} err */
  function remap(err) {
    if (err instanceof ProviderError && err.status === 400 && /API_KEY_INVALID|API key not valid/i.test(err.message)) {
      return new ProviderError('auth', err.message, { status: 400, provider: name });
    }
    return err;
  }

  /** @param {any} req */
  function buildBody(req) {
    const caps = capabilities(req.model);
    if (req.tools?.length && caps.tools === 'none') throw new ProviderError('not_supported', `${req.model} has no tool calling`, { provider: name });
    if (req.schema && caps.structuredOutput === 'none') throw new ProviderError('not_supported', `${req.model} has no structured output`, { provider: name });
    /** @type {Record<string, any>} */
    const body = { contents: toContents(req.messages) };
    const system = [req.system, req.schema ? jsonInstruction(req.schema) : null].filter(Boolean).join('\n\n');
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (req.tools?.length) {
      body.tools = [{ functionDeclarations: req.tools.map((/** @type {any} */ t) => ({ name: t.name, description: t.description, parameters: t.inputSchema })) }];
    }
    /** @type {Record<string, unknown>} */
    const gen = {};
    if (req.maxTokens !== undefined) gen.maxOutputTokens = req.maxTokens;
    if (req.temperature !== undefined) gen.temperature = req.temperature;
    if (req.schema) {
      gen.responseMimeType = 'application/json';
      if (caps.structuredOutput === 'schema') gen.responseSchema = stripSchema(req.schema);
    }
    body.generationConfig = gen;
    return body;
  }

  /** @param {any} req */
  const httpOpts = (req) => ({
    headers: headers(), signal: req.signal, timeoutMs: req.timeoutMs ?? deps.timeoutMs ?? cfg.timeoutMs, fetch: deps.fetch,
  });

  /** Throws when the answer was blocked or carries an error. @param {any} data */
  function check(data) {
    if (data?.error) {
      const code = Number(data.error.code);
      const kind = Number.isFinite(code) ? kindForStatus(code) : 'unknown';
      throw new ProviderError(kind, redact(`error: ${String(data.error.message ?? data.error.status ?? 'unknown')}`).slice(0, 300), { provider: name });
    }
    const block = data?.promptFeedback?.blockReason;
    if (block) throw new ProviderError('bad_response', `blocked by the provider's safety filter (${block})`, { provider: name });
  }

  /**
   * Folds one (partial) GenerateContentResponse into the accumulator; returns the new text.
   * @param {any} data @param {{ text: string, calls: ToolCall[], finish?: string, usage?: any }} acc
   */
  function absorb(data, acc) {
    check(data);
    if (data.usageMetadata) acc.usage = data.usageMetadata;
    const cand = data.candidates?.[0];
    if (!cand) return '';
    if (cand.finishReason) acc.finish = cand.finishReason;
    let text = '';
    for (const p of cand.content?.parts ?? []) {
      if (p.thought === true) continue;
      if (typeof p.text === 'string') text += p.text;
      if (p.functionCall) {
        /** @type {ToolCall} */
        // Ids unique across turns: after a fallback, providers that match results by id (Anthropic) need that.
        const call = { id: p.functionCall.id ?? `call_${randomUUID().slice(0, 12)}`, name: p.functionCall.name, args: asArgs(p.functionCall.args, name) };
        if (p.thoughtSignature) call.thoughtSignature = p.thoughtSignature;
        acc.calls.push(call);
      }
    }
    acc.text += text;
    return text;
  }

  /** @param {any} req @param {{ text: string, calls: ToolCall[], finish?: string, usage?: any }} acc @param {number} started */
  function result(req, acc, started) {
    const meta = acc.usage ?? {};
    const out = tokens(meta.candidatesTokenCount);
    const thoughts = tokens(meta.thoughtsTokenCount) ?? 0;
    const u = { inputTokens: tokens(meta.promptTokenCount), outputTokens: out === null ? null : out + thoughts };
    const costUsd = estimateCost(u, modelCfg(req.model)?.price);
    /** @type {any} */
    const r = {
      text: acc.text, toolCalls: acc.calls, stopReason: stopReason(acc.finish, acc.calls.length > 0), model: req.model,
      usage: { ...u, costUsd, costBasis: costUsd === null ? null : 'estimate' }, durationMs: Date.now() - started,
    };
    if (req.schema && !acc.calls.length) r.json = parseJsonText(acc.text, name);
    return r;
  }

  /** @param {any} req */
  async function generate(req) {
    const started = Date.now();
    const body = buildBody(req);
    let data;
    try {
      data = await httpJson(name, `${baseUrl}/models/${modelPath(req.model)}:generateContent`, { ...httpOpts(req), body });
    } catch (err) { throw remap(err); }
    check(data);
    if (!data?.candidates?.length) throw new ProviderError('bad_response', "blocked by the provider's safety filter (no candidates)", { provider: name });
    const acc = { text: '', calls: [] };
    absorb(data, acc);
    return result(req, acc, started);
  }

  /** @param {any} req */
  async function* stream(req) {
    const started = Date.now();
    const body = buildBody(req);
    try {
      const res = await httpRequest(name, `${baseUrl}/models/${modelPath(req.model)}:streamGenerateContent?alt=sse`, { ...httpOpts(req), body });
      /** @type {{ text: string, calls: ToolCall[], finish?: string, usage?: any }} */
      const acc = { text: '', calls: [] };
      let candidates = false;
      for await (const ev of readSSE(res)) {
        let data;
        try { data = JSON.parse(ev.data); } catch { throw new ProviderError('bad_response', 'stream event is not JSON', { provider: name }); }
        if (data?.candidates?.length) candidates = true;
        const text = absorb(data, acc);
        if (text) yield { type: 'text', text };
      }
      if (!candidates) throw new ProviderError('bad_response', "blocked by the provider's safety filter (no candidates)", { provider: name });
      const r = result(req, acc, started);
      for (const call of r.toolCalls) yield { type: 'tool_call', call };
      yield { type: 'done', result: r };
    } catch (err) {
      if (req.signal?.aborted) throw new ProviderError('cancelled', 'request cancelled', { provider: name });
      throw classifyError(remap(err), name);
    }
  }

  /** @param {{ signal?: AbortSignal }} [opts] */
  async function listModels(opts = {}) {
    /** @type {{ id: string, contextWindow?: number }[]} */
    const out = [];
    let pageToken = '';
    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const query = `pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      let data;
      try {
        data = await httpJson(name, `${baseUrl}/models?${query}`, {
          headers: headers(), signal: opts.signal, timeoutMs: deps.timeoutMs ?? cfg.timeoutMs, fetch: deps.fetch,
        });
      } catch (err) { throw remap(err); }
      if (!Array.isArray(data?.models)) throw new ProviderError('bad_response', 'model list has no models', { provider: name });
      for (const m of data.models) {
        if (typeof m?.name !== 'string' || !m.supportedGenerationMethods?.includes('generateContent')) continue;
        out.push({ id: m.name.replace(/^models\//, ''), ...(typeof m.inputTokenLimit === 'number' ? { contextWindow: m.inputTokenLimit } : {}) });
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }
    return out;
  }

  return { name, type: cfg.type, billing: cfg.billing, data: cfg.data, capabilities, generate, stream, listModels };
}
