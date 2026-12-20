// @ts-check
/**
 * Adapter for a local Ollama server (/api/chat). Free and keyless; prompts stay on this machine
 * as long as baseUrl is a loopback address (config validation enforces that for data: 'local').
 */
import { ProviderError, classifyError, httpJson, httpRequest, parseJsonText, readNDJSON, redact, tokens } from './base.mjs';

/**
 * @typedef {{ id: string, tier?: string, contextWindow?: number, tools?: boolean,
 *             structuredOutput?: 'schema' | 'json' | 'none' }} ModelCfg
 * @typedef {{ type: string, enabled?: boolean, billing: string, data: string, baseUrl: string,
 *             structuredOutput?: 'schema' | 'json' | 'none', headers?: Record<string, string>, timeoutMs?: number,
 *             models?: ModelCfg[] }} ProviderCfg
 * @typedef {{ apiKey?: string | null, fetch?: typeof fetch, timeoutMs?: number }} Deps
 * @typedef {{ id: string, name: string, args: object }} ToolCall
 */

/** @param {object} schema */
const jsonInstruction = (schema) => `Answer with one JSON object that matches this JSON Schema: ${JSON.stringify(schema)}`;

/** @param {string | undefined} reason @param {boolean} calls @returns {'end' | 'tool_use' | 'max_tokens' | 'other'} */
function stopReason(reason, calls) {
  if (reason === 'length') return 'max_tokens';
  if (calls) return 'tool_use';
  if (reason === 'stop' || !reason) return 'end';
  return 'other';
}

/** @param {unknown} v @param {string} provider @returns {object} */
function asArgs(v, provider) {
  let out = v;
  if (typeof v === 'string') {
    if (!v.trim()) return {};
    try { out = JSON.parse(v); } catch { throw new ProviderError('bad_response', 'tool call arguments are not valid JSON', { provider }); }
  }
  if (out === undefined || out === null) return {};
  if (typeof out !== 'object' || Array.isArray(out)) throw new ProviderError('bad_response', 'tool call arguments are not an object', { provider });
  return out;
}

/** @param {any} req @param {string | null} instruction */
function toMessages(req, instruction) {
  /** @type {Map<string, string>} */
  const callNames = new Map();
  const out = [];
  const system = [req.system, instruction].filter(Boolean).join('\n\n');
  if (system) out.push({ role: 'system', content: system });
  for (const m of req.messages) {
    if (m.role === 'tool') out.push({ role: 'tool', content: m.content, tool_name: m.name ?? callNames.get(m.toolCallId) ?? '' });
    else if (m.role === 'assistant' && m.toolCalls?.length) {
      for (const c of m.toolCalls) callNames.set(c.id, c.name);
      out.push({
        role: 'assistant', content: m.content ?? '',
        tool_calls: m.toolCalls.map((/** @type {ToolCall} */ c) => ({ function: { name: c.name, arguments: c.args ?? {} } })),
      });
    } else out.push({ role: m.role, content: m.content });
  }
  return out;
}

/** @param {string} name @param {ProviderCfg} cfg @param {Deps} deps */
export function createOllama(name, cfg, deps = {}) {
  const baseUrl = cfg.baseUrl.replace(/\/+$/, '');
  /** @param {string} id */
  const modelCfg = (id) => (cfg.models ?? []).find((m) => m.id === id);
  /** Models that answered "does not support tools". @type {Set<string>} */
  const noTools = new Set();

  /** @param {string} [model] */
  function capabilities(model) {
    const m = model ? modelCfg(model) : undefined;
    return {
      text: /** @type {const} */ (true), streaming: true,
      tools: m?.tools === false || noTools.has(model ?? '') ? /** @type {const} */ ('none') : /** @type {const} */ ('native'),
      structuredOutput: m?.structuredOutput ?? cfg.structuredOutput ?? 'schema',
      sessions: false, usage: true, cancellation: /** @type {const} */ (true),
      ...(m?.contextWindow ? { contextWindow: m.contextWindow } : {}),
    };
  }

  /** @param {any} req @param {boolean} stream */
  function buildBody(req, stream) {
    const caps = capabilities(req.model);
    if (req.tools?.length && caps.tools === 'none') throw new ProviderError('not_supported', `${req.model} has no tool calling`, { provider: name });
    if (req.schema && caps.structuredOutput === 'none') throw new ProviderError('not_supported', `${req.model} has no structured output`, { provider: name });
    const json = req.schema && caps.structuredOutput === 'json';
    /** @type {Record<string, unknown>} */
    const body = { model: req.model, messages: toMessages(req, json ? jsonInstruction(req.schema) : null), stream };
    if (req.tools?.length) {
      body.tools = req.tools.map((/** @type {any} */ t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    if (req.schema) body.format = json ? 'json' : req.schema;
    /** @type {Record<string, number>} */
    const options = {};
    if (req.maxTokens !== undefined) options.num_predict = req.maxTokens;
    if (req.temperature !== undefined) options.temperature = req.temperature;
    if (Object.keys(options).length) body.options = options;
    return body;
  }

  /** @param {any} req */
  const httpOpts = (req) => ({
    headers: { ...cfg.headers }, signal: req.signal, timeoutMs: req.timeoutMs ?? deps.timeoutMs ?? cfg.timeoutMs, fetch: deps.fetch,
  });

  /** @param {any} data */
  function check(data) {
    if (data?.error) throw new ProviderError('unknown', redact(`error: ${String(data.error)}`).slice(0, 300), { provider: name });
  }

  /** @param {any[] | undefined} raw @param {ToolCall[]} calls */
  function addCalls(raw, calls) {
    for (const tc of raw ?? []) {
      calls.push({ id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${calls.length}`, name: tc.function?.name ?? '', args: asArgs(tc.function?.arguments, name) });
    }
  }

  /** @param {any} req @param {string} text @param {ToolCall[]} calls @param {any} last @param {number} started */
  function result(req, text, calls, last, started) {
    /** @type {any} */
    const r = {
      text, toolCalls: calls, stopReason: stopReason(last?.done_reason, calls.length > 0), model: req.model,
      usage: { inputTokens: tokens(last?.prompt_eval_count), outputTokens: tokens(last?.eval_count), costUsd: 0, costBasis: 'free' },
      durationMs: Date.now() - started,
    };
    if (req.schema && !calls.length) r.json = parseJsonText(text, name);
    return r;
  }

  /**
   * Ollama answers HTTP 400 "<model> does not support tools" for models without tool calling:
   * that is not_supported (a fallback reason), and the model is remembered as tool-less so the
   * generic runtime uses the JSON protocol for it next time.
   * @param {unknown} err @param {any} req
   */
  function toolless(err, req) {
    if (err instanceof ProviderError && err.kind === 'invalid_request' && /does not support tools/i.test(err.message)) {
      noTools.add(req.model ?? '');
      return new ProviderError('not_supported', `${req.model} has no tool calling`, { provider: name });
    }
    return err;
  }

  /** @param {any} req */
  async function generate(req) {
    const started = Date.now();
    let data;
    try { data = await httpJson(name, `${baseUrl}/api/chat`, { ...httpOpts(req), body: buildBody(req, false) }); } catch (err) { throw toolless(err, req); }
    check(data);
    if (!data?.message) throw new ProviderError('bad_response', 'answer has no message', { provider: name });
    /** @type {ToolCall[]} */
    const calls = [];
    addCalls(data.message.tool_calls, calls);
    return result(req, data.message.content ?? '', calls, data, started);
  }

  /** @param {any} req */
  async function* stream(req) {
    const started = Date.now();
    const body = buildBody(req, true);
    try {
      let res;
      try { res = await httpRequest(name, `${baseUrl}/api/chat`, { ...httpOpts(req), body }); } catch (err) { throw toolless(err, req); }
      let text = '';
      /** @type {ToolCall[]} */
      const calls = [];
      let last = null;
      for await (const chunk of readNDJSON(res, name)) {
        check(chunk);
        const delta = chunk.message?.content;
        if (typeof delta === 'string' && delta) { text += delta; yield { type: 'text', text: delta }; }
        addCalls(chunk.message?.tool_calls, calls);
        if (chunk.done) { last = chunk; break; }
      }
      if (!last) throw new ProviderError('bad_response', 'stream ended before done', { provider: name });
      const r = result(req, text, calls, last, started);
      for (const call of calls) yield { type: 'tool_call', call };
      yield { type: 'done', result: r };
    } catch (err) {
      if (req.signal?.aborted) throw new ProviderError('cancelled', 'request cancelled', { provider: name });
      throw classifyError(err, name);
    }
  }

  /** @param {{ signal?: AbortSignal }} [opts] */
  async function listModels(opts = {}) {
    const data = await httpJson(name, `${baseUrl}/api/tags`, {
      headers: { ...cfg.headers }, signal: opts.signal, timeoutMs: deps.timeoutMs ?? cfg.timeoutMs, fetch: deps.fetch,
    });
    if (!Array.isArray(data?.models)) throw new ProviderError('bad_response', 'model list has no models', { provider: name });
    return data.models.filter((/** @type {any} */ m) => typeof m?.name === 'string').map((/** @type {any} */ m) => ({ id: m.name }));
  }

  return { name, type: cfg.type, billing: cfg.billing, data: cfg.data, capabilities, generate, stream, listModels };
}
