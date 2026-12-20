// @ts-check
/**
 * Claude through the Claude Code CLI in print mode, on the existing subscription (billing:
 * 'subscription'). Runs as a pure model: no built-in tools (`--tools ""`), no MCP servers, its own
 * system prompt, an empty working directory (no CLAUDE.md is loaded). ANTHROPIC_API_KEY and every
 * other provider key are removed from the child's environment, so the CLI can never switch to
 * billed API usage behind the founder's back. Tool calling is not native here; the generic
 * runtime uses its JSON action protocol (structured output) instead.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProviderError, redact, tokens } from './base.mjs';

/**
 * Variables that would turn the subscription CLI into billed usage (API key or token, Bedrock,
 * Vertex, cloud credentials) or leak other keys. ANTHROPIC_BASE_URL stays: hosted environments
 * route the subscription through it.
 */
const SCRUB = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY|XAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|DEEPSEEK_API_KEY|HARNESS_AUTONOMOUS|CLAUDE_CODE_USE_BEDROCK|CLAUDE_CODE_USE_VERTEX|CLAUDE_CODE_USE_FOUNDRY|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_BEARER_TOKEN_BEDROCK|GOOGLE_APPLICATION_CREDENTIALS|AZURE_API_KEY)$/;

/**
 * @param {Record<string, string | undefined>} env @param {string[]} extra names of configured key variables
 * @returns {Record<string, string>}
 */
export function childEnv(env, extra = []) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !SCRUB.test(k) && !extra.includes(k)) out[k] = v;
  return out;
}

/** Renders messages as one prompt. With a session, only what came after the last assistant turn. @param {any[]} messages @param {boolean} resumed */
export function renderPrompt(messages, resumed) {
  let list = messages;
  if (resumed) {
    const last = messages.map((m) => m.role).lastIndexOf('assistant');
    list = messages.slice(last + 1);
  }
  if (list.length === 1 && list[0].role === 'user') return list[0].content;
  return list.map((m) => {
    if (m.role === 'tool') return `Tool result (${m.name ?? 'tool'}${m.toolCallId ? `, ${m.toolCallId}` : ''}):\n${m.content}`;
    return `${m.role === 'assistant' ? 'Assistant' : 'User'}:\n${m.content}`;
  }).join('\n\n');
}

/** @param {any} out @param {string} requested @param {number} durationMs @param {string} provider */
function toResult(out, requested, durationMs, provider) {
  if (!out || out.type !== 'result') throw new ProviderError('bad_response', 'claude CLI gave no result object', { provider });
  if (out.is_error || (out.subtype && out.subtype !== 'success')) {
    const status = Number(out.api_error_status);
    const kind = status === 429 ? 'rate_limit' : status === 401 ? 'auth' : status === 403 ? 'permission' : status >= 500 ? 'unavailable'
      : /rate|usage limit/i.test(String(out.result)) ? 'rate_limit' : 'unknown';
    throw new ProviderError(kind, `claude CLI: ${redact(String(out.result ?? out.subtype)).slice(0, 300)}`, { provider, status: status || undefined });
  }
  const u = out.usage ?? {};
  const inputTokens = tokens(u.input_tokens) === null ? null
    : (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  const usedModel = Object.keys(out.modelUsage ?? {})[0] ?? requested;
  return {
    text: typeof out.result === 'string' ? out.result : '',
    toolCalls: [],
    json: out.structured_output,
    stopReason: out.stop_reason === 'max_tokens' ? 'max_tokens' : 'end',
    usage: {
      inputTokens,
      outputTokens: tokens(u.output_tokens),
      costUsd: typeof out.total_cost_usd === 'number' ? out.total_cost_usd : null,
      // The CLI reports list prices; on the subscription nothing is billed per token.
      costBasis: typeof out.total_cost_usd === 'number' ? 'list-price-equivalent' : null,
    },
    model: usedModel,
    session: typeof out.session_id === 'string' ? out.session_id : undefined,
    durationMs,
    contextWindow: out.modelUsage?.[usedModel]?.contextWindow,
  };
}

/**
 * @param {string} name @param {any} cfg
 * @param {{ env?: Record<string, string | undefined>, spawn?: typeof nodeSpawn, timeoutMs?: number, keyVars?: string[], workDir?: string }} [deps]
 */
export function createClaudeCli(name, cfg, deps = {}) {
  const spawnFn = deps.spawn ?? nodeSpawn;
  const command = cfg.command ?? 'claude';
  // A fresh private directory per call (mkdtemp, 0700): nothing can be planted there beforehand
  // (.claude/settings.json with hooks, CLAUDE.md), and project settings are not loaded anyway.
  const workBase = deps.workDir ?? tmpdir();
  /** @type {Map<string, number>} */
  const seenContext = new Map();
  // With --json-schema the CLI gives the model exactly one tool, StructuredOutput (seen live).
  // Models that know other tool names from their instructions try those natively and fail.
  const SCHEMA_HINT = '\n\nIn this session you have exactly one callable tool: StructuredOutput. Give every answer by calling'
    + ' StructuredOutput; whatever the instructions above call a tool or an action goes INSIDE its argument as JSON.'
    + ' Calling any other tool name directly fails.';

  /** @param {any} req @param {boolean} streaming */
  function args(req, streaming) {
    const a = ['-p', '--output-format', streaming ? 'stream-json' : 'json', '--tools', '', '--strict-mcp-config', '--setting-sources', 'user',
      '--system-prompt', (req.system || 'You are a precise assistant.') + (req.schema ? SCHEMA_HINT : '')];
    if (streaming) a.push('--verbose', '--include-partial-messages');
    if (req.model && req.model !== 'inherit') a.push('--model', req.model);
    if (req.schema) a.push('--json-schema', JSON.stringify(req.schema));
    if (req.session) a.push('--resume', req.session);
    else if (!req.keepSession) a.push('--no-session-persistence');
    return a;
  }

  /**
   * Runs the CLI; calls onLine for every stdout line, resolves with the full stdout.
   * @param {any} req @param {boolean} streaming @param {(line: string) => void} [onLine]
   */
  function run(req, streaming, onLine) {
    return new Promise((resolve, reject) => {
      const workDir = mkdtempSync(path.join(workBase, 'nordbrise-cli-'));
      const cleanup = () => { try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ } };
      const timeoutMs = req.timeoutMs ?? deps.timeoutMs ?? cfg.timeoutMs ?? 300_000;
      /** @type {import('node:child_process').ChildProcess} */
      let child;
      try {
        child = spawnFn(command, args(req, streaming), { cwd: workDir, env: childEnv(deps.env ?? process.env, deps.keyVars), stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        cleanup();
        reject(new ProviderError('unavailable', `cannot start ${command}: ${redact(String(err)).slice(0, 200)}`, { provider: name }));
        return;
      }
      let out = '';
      let err = '';
      let pending = '';
      /** @type {ProviderError | null} */
      let stopped = null;
      const stop = (/** @type {ProviderError} */ e) => { if (!stopped) { stopped = e; child.kill('SIGTERM'); } };
      const timer = setTimeout(() => stop(new ProviderError('timeout', `no answer within ${timeoutMs} ms`, { provider: name })), timeoutMs);
      const onAbort = () => stop(new ProviderError('cancelled', 'request cancelled', { provider: name }));
      if (req.signal?.aborted) onAbort();
      req.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (d) => {
        out += d;
        if (!onLine) return;
        pending += d;
        let i;
        while ((i = pending.indexOf('\n')) >= 0) { onLine(pending.slice(0, i)); pending = pending.slice(i + 1); }
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (d) => { if (err.length < 4000) err += d; });
      child.on('error', (e) => {
        const code = /** @type {any} */ (e).code;
        stop(new ProviderError('unavailable', code === 'ENOENT' ? `${command} is not installed` : `cannot run ${command}`, { provider: name }));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        cleanup();
        req.signal?.removeEventListener('abort', onAbort);
        if (onLine && pending) onLine(pending);
        if (stopped) return reject(stopped);
        if (code !== 0 && !out.trim()) return reject(new ProviderError('unknown', `${command} exited with ${code}: ${redact(err).slice(0, 300)}`, { provider: name }));
        resolve(out);
      });
      child.stdin?.on('error', () => { /* the child closed stdin early; the exit code tells the rest */ });
      child.stdin?.end(renderPrompt(req.messages ?? [], Boolean(req.session)));
    });
  }

  /** @param {string} out */
  function lastResult(out) {
    const lines = out.trim().split('\n').reverse();
    for (const l of lines) {
      try { const j = JSON.parse(l); if (j?.type === 'result') return j; } catch { /* not a JSON line */ }
    }
    try { return JSON.parse(out); } catch { return null; }
  }

  return {
    name,
    type: cfg.type,
    billing: cfg.billing,
    data: cfg.data,
    /** @param {string} [model] */
    capabilities(model) {
      const m = (cfg.models ?? []).find((/** @type {any} */ x) => x.id === model);
      return {
        text: true, streaming: true, tools: 'none', structuredOutput: 'schema', sessions: true, usage: true, cancellation: true,
        contextWindow: m?.contextWindow ?? seenContext.get(model ?? 'inherit') ?? null,
      };
    },
    /** @param {any} req */
    async generate(req) {
      const t0 = Date.now();
      const out = await run(req, false);
      const r = toResult(lastResult(out), req.model ?? 'inherit', Date.now() - t0, name);
      if (r.contextWindow) seenContext.set(req.model ?? 'inherit', r.contextWindow);
      if (req.schema && r.json === undefined) throw new ProviderError('bad_response', 'claude CLI returned no structured output', { provider: name });
      return r;
    },
    /** @param {any} req */
    async *stream(req) {
      const t0 = Date.now();
      /** @type {string[]} */
      const queue = [];
      /** @type {(() => void) | null} */
      let wake = null;
      let done = false;
      /** @type {unknown} */
      let failure = null;
      /** @type {any} */
      let final = null;
      run(req, true, (line) => {
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (ev?.type === 'result') final = ev;
        const d = ev?.type === 'stream_event' ? ev.event?.delta : null;
        if (d?.type === 'text_delta' && typeof d.text === 'string') { queue.push(d.text); wake?.(); }
      }).then(() => { done = true; wake?.(); }, (e) => { failure = e; done = true; wake?.(); });
      while (!done || queue.length) {
        if (queue.length) { yield { type: 'text', text: /** @type {string} */ (queue.shift()) }; continue; }
        await new Promise((r) => { wake = () => { wake = null; r(undefined); }; });
      }
      if (failure) throw failure;
      yield { type: 'done', result: toResult(final, req.model ?? 'inherit', Date.now() - t0, name) };
    },
    /** Availability check (the CLI starts) plus the configured aliases; the CLI has no model list. */
    async listModels() {
      await new Promise((resolve, reject) => {
        const child = spawnFn(command, ['--version'], { env: childEnv(deps.env ?? process.env, deps.keyVars), stdio: ['ignore', 'pipe', 'ignore'] });
        const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new ProviderError('timeout', `${command} --version hung`, { provider: name })); }, 20_000);
        child.on('error', () => { clearTimeout(timer); reject(new ProviderError('unavailable', `${command} is not installed`, { provider: name })); });
        child.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve(undefined) : reject(new ProviderError('unavailable', `${command} --version failed`, { provider: name })); });
      });
      return (cfg.models ?? []).map((/** @type {any} */ m) => ({ id: m.id, contextWindow: m.contextWindow }));
    },
  };
}
