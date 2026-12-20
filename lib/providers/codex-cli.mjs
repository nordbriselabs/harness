// @ts-check
/**
 * OpenAI Codex through the official Codex CLI (`codex exec`), as a PURE MODEL on the founder's
 * ChatGPT plan. Optional and off by default (not on the provider allowlist).
 *
 * Why so strict: Codex is an agent with its own tools (shell, file edits, browser, MCP, apps).
 * Those tools would run past the harness guard. So, layered:
 *
 * 1. Billing: before the first request `codex login status` must say exactly "Logged in using
 *    ChatGPT". Any other login (API key, access token, Bedrock …) is refused as `policy`: it
 *    would bill per token, and the platform never switches silently to paid API usage.
 *    API-key variables are removed from the child environment.
 * 2. No tools: `--sandbox read-only`, an empty private working directory, `--ephemeral`,
 *    `--ignore-user-config`, `--ignore-rules`, `--skip-git-repo-check`, `--no-subagents` and the
 *    known tool features disabled.
 * 3. Enforcement: the JSONL event stream (`--json`) is checked against an ALLOW-list of item
 *    types (agent_message, reasoning, todo_list). Any other item (command_execution,
 *    file_change, mcp_tool_call, web_search, …) kills the process at once and the request fails
 *    with `policy`; its output is discarded. Tool calls for harness tools go through the
 *    generic runtime's JSON action protocol, like with the Claude CLI.
 *
 * Verified against the help output and event names of Codex CLI 0.179.0. Not verified live
 * (no ChatGPT login was available): see docs/central-manager.md, "Known limitations".
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProviderError, redact, tokens } from './base.mjs';
import { childEnv, renderPrompt } from './claude-cli.mjs';

export const ALLOWED_ITEMS = new Set(['agent_message', 'reasoning', 'todo_list']);
const DISABLED_FEATURES = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'browser_use_external', 'in_app_browser', 'computer_use', 'image_generation', 'view_image', 'tool_suggest'];
const EXTRA_SCRUB = ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID'];
const SUBSCRIPTION_LOGIN = /^Logged in using ChatGPT\s*$/m;

/** @param {string} msg @returns {'rate_limit' | 'auth' | 'unavailable' | 'unknown'} */
function kindOf(msg) {
  if (/rate.?limit|usage limit|too many requests|429/i.test(msg)) return 'rate_limit';
  if (/401|unauthori[sz]ed|not logged in|log ?in|expired|refresh token/i.test(msg)) return 'auth';
  if (/5\d\d|overloaded|unavailable|stream disconnected|connection/i.test(msg)) return 'unavailable';
  return 'unknown';
}

/**
 * @param {string} name @param {any} cfg
 * @param {{ env?: Record<string, string | undefined>, spawn?: typeof nodeSpawn, timeoutMs?: number, keyVars?: string[], workDir?: string }} [deps]
 */
export function createCodexCli(name, cfg, deps = {}) {
  const spawnFn = deps.spawn ?? nodeSpawn;
  const command = cfg.command ?? 'codex';
  const env = () => childEnv(deps.env ?? process.env, [...(deps.keyVars ?? []), ...EXTRA_SCRUB]);
  /** @type {{ at: number, ok: boolean, detail: string } | null} */
  let login = null;

  /**
   * Runs the CLI with args; collects stdout, calls onLine per line (may stop the run).
   * @param {string[]} args @param {{ input?: string, cwd?: string, timeoutMs: number, signal?: AbortSignal, onLine?: (l: string, stop: (e: ProviderError) => void) => void }} o
   * @returns {Promise<{ code: number | null, out: string, err: string }>}
   */
  function exec(args, o) {
    return new Promise((resolve, reject) => {
      /** @type {import('node:child_process').ChildProcess} */
      let child;
      try {
        child = spawnFn(command, args, { cwd: o.cwd, env: env(), stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        reject(new ProviderError('unavailable', `cannot start ${command}: ${redact(String(e)).slice(0, 200)}`, { provider: name }));
        return;
      }
      let out = ''; let err = ''; let pending = '';
      /** @type {ProviderError | null} */
      let stopped = null;
      const stop = (/** @type {ProviderError} */ e) => { if (!stopped) { stopped = e; child.kill('SIGKILL'); } };
      const timer = setTimeout(() => stop(new ProviderError('timeout', `no answer within ${o.timeoutMs} ms`, { provider: name })), o.timeoutMs);
      const onAbort = () => stop(new ProviderError('cancelled', 'request cancelled', { provider: name }));
      if (o.signal?.aborted) onAbort();
      o.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (d) => {
        out += d;
        pending += d;
        let i;
        while ((i = pending.indexOf('\n')) >= 0) { o.onLine?.(pending.slice(0, i), stop); pending = pending.slice(i + 1); }
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (d) => { if (err.length < 4000) err += d; });
      child.on('error', (e) => stop(new ProviderError('unavailable', /** @type {any} */ (e).code === 'ENOENT' ? `${command} is not installed` : `cannot run ${command}`, { provider: name })));
      child.on('close', (code) => {
        clearTimeout(timer);
        o.signal?.removeEventListener('abort', onAbort);
        if (pending) o.onLine?.(pending, stop);
        if (stopped) return reject(stopped);
        resolve({ code, out, err });
      });
      child.stdin?.on('error', () => { /* closed early */ });
      child.stdin?.end(o.input ?? '');
    });
  }

  /** The login must be the ChatGPT plan; checked again every 10 minutes. @param {AbortSignal} [signal] */
  async function requireSubscription(signal) {
    if (login && Date.now() - login.at < 600_000) {
      if (!login.ok) throw new ProviderError(login.detail.startsWith('not logged in') ? 'auth' : 'policy', login.detail, { provider: name });
      return;
    }
    const r = await exec(['login', 'status'], { timeoutMs: 20_000, signal });
    const text = `${r.out}\n${r.err}`;
    if (SUBSCRIPTION_LOGIN.test(text)) { login = { at: Date.now(), ok: true, detail: 'ChatGPT plan' }; return; }
    const detail = /not logged in/i.test(text)
      ? 'not logged in: run `codex login` (Sign in with ChatGPT) on this machine'
      : 'codex is not logged in with a ChatGPT plan (API key or other login); refused because it would bill per token';
    login = { at: Date.now(), ok: false, detail };
    throw new ProviderError(detail.startsWith('not logged in') ? 'auth' : 'policy', detail, { provider: name });
  }

  return {
    name,
    type: cfg.type,
    billing: cfg.billing,
    data: cfg.data,
    /** @param {string} [model] */
    capabilities(model) {
      const m = (cfg.models ?? []).find((/** @type {any} */ x) => x.id === model);
      return { text: true, streaming: false, tools: 'none', structuredOutput: 'schema', sessions: false, usage: true, cancellation: true, contextWindow: m?.contextWindow ?? null };
    },
    /** @param {any} req */
    async generate(req) {
      const t0 = Date.now();
      await requireSubscription(req.signal);
      const dir = mkdtempSync(path.join(deps.workDir ?? tmpdir(), 'nordbrise-codex-'));
      try {
        const args = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only',
          '--no-subagents', '--color', 'never', '-C', dir, ...DISABLED_FEATURES.flatMap((f) => ['--disable', f])];
        if (req.model && req.model !== 'default') args.push('--model', req.model);
        if (req.schema) {
          writeFileSync(path.join(dir, 'schema.json'), JSON.stringify(req.schema));
          args.push('--output-schema', path.join(dir, 'schema.json'));
        }
        args.push('-');
        const prompt = `${req.system ? `# Instructions\n\n${req.system}\n\n# Conversation\n\n` : ''}${renderPrompt(req.messages ?? [], false)}`;
        let text = '';
        /** @type {any} */
        let usage = null;
        /** @type {string | null} */
        let failure = null;
        await exec(args, {
          input: prompt, cwd: dir, timeoutMs: req.timeoutMs ?? deps.timeoutMs ?? cfg.timeoutMs ?? 300_000, signal: req.signal,
          onLine: (line, stop) => {
            let ev;
            try { ev = JSON.parse(line); } catch { return; }
            const type = String(ev?.type ?? '');
            if (type.startsWith('item.')) {
              const it = String(ev.item?.type ?? ev.item?.item_type ?? '');
              if (!ALLOWED_ITEMS.has(it)) { stop(new ProviderError('policy', `codex tried to use its own tool (${it || 'unknown item'}); refused: Codex tools bypass the harness guard`, { provider: name })); return; }
              if (it === 'agent_message' && type === 'item.completed' && typeof ev.item.text === 'string') text = ev.item.text;
            } else if (type === 'turn.completed') usage = ev.usage ?? null;
            else if (type === 'turn.failed' || type === 'error') failure = String(ev.error?.message ?? ev.message ?? 'codex failed');
          },
        });
        if (failure) throw new ProviderError(kindOf(failure), `codex: ${redact(failure).slice(0, 300)}`, { provider: name });
        /** @type {any} */
        let json;
        if (req.schema) {
          try { json = JSON.parse(text); } catch { throw new ProviderError('bad_response', 'codex returned no structured output', { provider: name }); }
        }
        return {
          text, toolCalls: [], json, stopReason: 'end', model: req.model ?? 'default', durationMs: Date.now() - t0,
          usage: { inputTokens: tokens(usage?.input_tokens), outputTokens: tokens(usage?.output_tokens), costUsd: null, costBasis: null },
        };
      } finally {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    },
    /** Availability and login check; Codex has no model list we rely on, so the configured ids. */
    async listModels() {
      await requireSubscription();
      return (cfg.models ?? []).map((/** @type {any} */ m) => ({ id: m.id, contextWindow: m.contextWindow }));
    },
    /** Authentication state for the Control Center, without sending anything to OpenAI. */
    async authStatus() {
      login = null;
      try { await requireSubscription(); return { state: 'ok', method: 'chatgpt-plan', detail: 'Logged in using ChatGPT' }; } catch (e) {
        const pe = /** @type {ProviderError} */ (e);
        return { state: pe.kind === 'policy' ? 'refused' : pe.kind === 'auth' ? 'missing' : 'unavailable', method: 'codex-cli', detail: pe.message };
      }
    },
  };
}
