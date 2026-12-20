// @ts-check
/**
 * Adapter for OpenAI Chat Completions compatible APIs: OpenAI, xAI (Grok) and DeepSeek.
 * The key goes only into the Authorization header.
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

/** Instruction appended to the system prompt when only JSON mode (no schema enforcement) is available. @param {object} schema */
const jsonInstruction = (schema) => `Answer with one JSON object that matches this JSON Schema: ${JSON.stringify(schema)}`;

/** @param {string} kind @returns {'end' | 'tool_use' | 'max_tokens' | 'other'} */
function stopReason(kind) {
  if (kind === 'stop') return 'end';
  if (kind === 'tool_calls' || kind === 'function_call') return 'tool_use';
  if (kind === 'length') return 'max_tokens';
  return 'other';
}

/** Tool-call arguments as an object; anything else is a bad answer. @param {unknown} raw @param {string} provider */
function parseArgs(raw, provider) {
  let v = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return {};
    try { v = JSON.parse(raw); } catch { throw new ProviderError('bad_response', 'tool call arguments are not valid JSON', { provider }); }
  }
  if (v === null || v === undefined) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new ProviderError('bad_response', 'tool call arguments are not an object', { provider });
  return v;
}

/** @param {any} req @param {string | null} instruction */
function toMessages(req, instruction) {
  const out = [];
  const system = [req.system, instruction].filter(Boolean).join('\n\n');
  if (system) out.push({ role: 'system', content: system });
  for (const m of req.messages) {
    if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
    else if (m.role === 'assistant' && m.toolCalls?.length) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((/** @type {ToolCall} */ c) => ({
          id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
        })),
      });
    } else out.push({ role: m.role, content: m.content });
  }
  return out;
}

/**
 * @param {string} name @param {ProviderCfg} cfg @param {Deps} deps
 */
export function createOpenAICompatible(name, cfg, deps) {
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
    // A provider without apiKeyEnv is a keyless local server (llama.cpp, vLLM, LM Studio): config
    // validation requires apiKeyEnv for billing "api", and "free" only on a loopback baseUrl.
    if (!cfg.apiKeyEnv) return { ...cfg.headers };
    if (!deps.apiKey) throw new ProviderError('auth', `no API key: set ${cfg.apiKeyEnv}`, { provider: name });
    return { ...cfg.headers, authorization: `Bearer ${deps.apiKey}` };
  }

  /** @param {any} req @param {boolean} stream */
  function buildBody(req, stream) {
    const caps = capabilities(req.model);
    if (req.tools?.length && caps.tools === 'none') throw new ProviderError('not_supported', `${req.model} has no tool calling`, { provider: name });
    if (req.schema && caps.structuredOutput === 'none') throw new ProviderError('not_supported', `${req.model} has no structured output`, { provider: name });
    const json = req.schema && caps.structuredOutput === 'json';
    /** @type {Record<string, unknown>} */
    const body = { model: req.model, messages: toMessages(req, json ? jsonInstruction(req.schema) : null) };
    if (req.tools?.length) {
      body.tools = req.tools.map((/** @type {any} */ t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    if (req.schema) {
      body.response_format = json ? { type: 'json_object' } : { type: 'json_schema', json_schema: { name: 'result', schema: req.schema } };
    }
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (stream) { body.stream = true; body.stream_options = { include_usage: true }; }
    return body;
  }

  /** @param {any} req */
  const httpOpts = (req) => ({
    headers: headers(), signal: req.signal, timeoutMs: req.timeoutMs ?? deps.timeoutMs ?? cfg.timeoutMs, fetch: deps.fetch,
  });

  /**
   * @param {any} req @param {string} text @param {ToolCall[]} toolCalls @param {string} finish
   * @param {any} rawUsage @param {number} started
   */
  function result(req, text, toolCalls, finish, rawUsage, started) {
    const u = { inputTokens: tokens(rawUsage?.prompt_tokens), outputTokens: tokens(rawUsage?.completion_tokens) };
    const costUsd = estimateCost(u, modelCfg(req.model)?.price);
    let reason = stopReason(finish);
    if (toolCalls.length && reason === 'end') reason = 'tool_use';
    /** @type {any} */
    const r = {
      text, toolCalls, stopReason: reason, model: req.model,
      usage: { ...u, costUsd, costBasis: costUsd === null ? null : 'estimate' }, durationMs: Date.now() - started,
    };
    if (req.schema && !toolCalls.length) r.json = parseJsonText(text, name);
    return r;
  }

  /** @param {any} req */
  async function generate(req) {
    const started = Date.now();
    const body = buildBody(req, false);
    const data = await httpJson(name, `${baseUrl}/chat/completions`, { ...httpOpts(req), body });
    const choice = data?.choices?.[0];
    if (!choice?.message) throw new ProviderError('bad_response', 'answer has no choices', { provider: name });
    const calls = (choice.message.tool_calls ?? []).map((/** @type {any} */ c) => ({
      id: c.id, name: c.function?.name, args: parseArgs(c.function?.arguments, name),
    }));
    return result(req, choice.message.content ?? '', calls, choice.finish_reason, data.usage, started);
  }

  /** @param {any} req */
  async function* stream(req) {
    const started = Date.now();
    const body = buildBody(req, true);
    try {
      const res = await httpRequest(name, `${baseUrl}/chat/completions`, { ...httpOpts(req), body });
      let text = '';
      let finish = '';
      let usage = null;
      /** @type {Map<number, { id: string, name: string, args: string }>} */
      const parts = new Map();
      for await (const ev of readSSE(res)) {
        if (ev.data === '[DONE]') break;
        let chunk;
        try { chunk = JSON.parse(ev.data); } catch { throw new ProviderError('bad_response', 'stream event is not JSON', { provider: name }); }
        if (chunk.error) throw new ProviderError('unknown', redact(`stream error: ${String(chunk.error.message ?? 'unknown')}`).slice(0, 300), { provider: name });
        if (chunk.usage) usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finish = choice.finish_reason;
        const delta = choice.delta ?? {};
        if (typeof delta.content === 'string' && delta.content) {
          text += delta.content;
          yield { type: 'text', text: delta.content };
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const p = parts.get(idx) ?? { id: '', name: '', args: '' };
          if (tc.id) p.id = tc.id;
          if (tc.function?.name) p.name = tc.function.name;
          if (tc.function?.arguments) p.args += tc.function.arguments;
          parts.set(idx, p);
        }
      }
      const calls = [...parts.entries()].sort((a, b) => a[0] - b[0])
        .map(([, p]) => ({ id: p.id, name: p.name, args: parseArgs(p.args, name) }));
      for (const call of calls) yield { type: 'tool_call', call };
      yield { type: 'done', result: result(req, text, calls, finish, usage, started) };
    } catch (err) {
      if (req.signal?.aborted) throw new ProviderError('cancelled', 'request cancelled', { provider: name });
      throw classifyError(err, name);
    }
  }

  /** @param {{ signal?: AbortSignal }} [opts] */
  async function listModels(opts = {}) {
    const data = await httpJson(name, `${baseUrl}/models`, {
      headers: headers(), signal: opts.signal, timeoutMs: deps.timeoutMs ?? cfg.timeoutMs, fetch: deps.fetch,
    });
    if (!Array.isArray(data?.data)) throw new ProviderError('bad_response', 'model list has no data', { provider: name });
    return data.data.filter((/** @type {any} */ m) => typeof m?.id === 'string').map((/** @type {any} */ m) => ({ id: m.id }));
  }

  return { name, type: cfg.type, billing: cfg.billing, data: cfg.data, capabilities, generate, stream, listModels };
}
