// @ts-check
/**
 * Universal tool layer for the generic runtime: registration, discovery (MCP-shaped specs),
 * per-agent permissions, execution, result normalization, errors and an audit trail.
 *
 * Every write and every shell command goes through the SAME guard decision as Claude Code's
 * PreToolUse hook (hooks/guard.mjs → decide), always in its active (autonomous) mode, so no
 * model gets more than the existing guard allows, whichever provider it runs on. Commands run
 * with every provider key removed from their environment.
 */
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { decide, realDeps } from '../hooks/guard.mjs';
import { parseCommand } from '../hooks/shell.mjs';
import { redact } from './providers/base.mjs';

/** @typedef {{ name: string, description: string, inputSchema: any, permission: 'read' | 'write' | 'exec' }} ToolDef */

/** @type {Record<string, ToolDef>} */
export const TOOL_DEFS = {
  read_file: {
    name: 'read_file', permission: 'read',
    description: 'Read a text file of the project. Optional 1-based line offset and line limit.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['path'] },
  },
  list_files: {
    name: 'list_files', permission: 'read',
    description: 'List project files below a directory (default: the project root). Skips .git and node_modules.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, max: { type: 'integer' } } },
  },
  search: {
    name: 'search', permission: 'read',
    description: 'Search project files for a regular expression. Returns file:line: text lines.',
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] },
  },
  write_file: {
    name: 'write_file', permission: 'write',
    description: 'Create or overwrite a project file with the given content. Rule files are refused.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  },
  edit_file: {
    name: 'edit_file', permission: 'write',
    description: 'Replace one exact occurrence of old_text with new_text in a project file.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] },
  },
  run_command: {
    name: 'run_command', permission: 'exec',
    description: 'Run one shell command in the project root, within the harness guard allowlist (tests, git on claude/ branches, harness tools). Returns exit code and output.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout_ms: { type: 'integer' } }, required: ['command'] },
  },
};

/** Claude Code tool names in agent frontmatter → harness tools. */
const CLAUDE_TOOL_MAP = /** @type {Record<string, string[]>} */ ({
  Read: ['read_file'], Grep: ['search'], Glob: ['list_files'], Bash: ['run_command'], Edit: ['edit_file'], MultiEdit: ['edit_file'], Write: ['write_file'],
});

/**
 * Claude Code's tool list translated to harness tool names (no list = all tools, as in Claude Code).
 * Only for agent files without the neutral `capabilities:` line.
 * @param {string[] | null} claudeTools
 */
export function fromClaudeTools(claudeTools) {
  return claudeTools === null ? Object.keys(TOOL_DEFS) : [...new Set(claudeTools.flatMap((t) => CLAUDE_TOOL_MAP[t] ?? []))];
}

/**
 * The tools an agent may use: its neutral `capabilities:` (harness tool names), else its Claude
 * Code `tools:` translated; then narrowed by `agents.<name>.tools` in the config, which can only
 * narrow. Unknown capability names are an error, not silently dropped.
 * @param {{ capabilities?: string[] | null, tools: string[] | null }} agent @param {string[] | undefined} configTools
 */
export function agentToolNames(agent, configTools) {
  let names;
  if (agent.capabilities) {
    const unknown = agent.capabilities.filter((n) => !TOOL_DEFS[n]);
    if (unknown.length) throw new Error(`unknown capabilities: ${unknown.join(', ')} (known: ${Object.keys(TOOL_DEFS).join(', ')})`);
    names = [...new Set(agent.capabilities)];
  } else names = fromClaudeTools(agent.tools);
  if (configTools) names = names.filter((n) => configTools.includes(n));
  return names;
}

// Best effort: commands that destroy work or history and need a human yes. An agent that runs
// its own code can still delete files another way; the guard and the sandbox are the real limits.
const DESTRUCTIVE = [
  /\brm\s+([^;&|]*\s)?(-\w*[rRf]\w*|--recursive|--force)\b/,
  /\bgit\s+(reset\s+--hard|clean\s+([^;&|]*\s)?(-\w*[fdx]|--force)|branch\s+([^;&|]*\s)?(-D|--delete\s+--force|--force\s+--delete)|checkout\s+([^;&|]*\s)?(--\s|-f\b|--force|\.(\s|$))|restore\b|stash\s+(drop|clear)|update-ref\s+-d|reflog\s+expire|gc\s+[^;&|]*--prune|filter-branch|filter-repo)/,
  /\bgit\s+push\b[^;&|]*(\s-f\b|\s-\w*f|--force|--delete|--mirror|--prune|\s-d\b|\s:\S|\s\+\S)/,
  /\b(dd|mkfs\w*|shred|truncate|wipefs)\b/,
  /\bchmod\s+-R\b|\bchown\b/,
  /\bfind\b[^;&|]*\s(-delete|-exec(dir)?\s+rm)\b/,
  /\bxargs\s+(-\S+\s+(\d+\s+)?)*rm\b/,
];

const MAX_CHECKED = 16_384;
/**
 * Checks the raw command and, per segment, the words as bash sees them after quote removal
 * (`rm "-rf" x`, `r''m -rf x`). Very long commands count as destructive: the patterns are not
 * linear, and such a command needs a human look anyway.
 * @param {string} command
 */
export function isDestructive(command) {
  if (command.length > MAX_CHECKED) return true;
  const texts = [command];
  try { texts.push(...parseCommand(command).segments.map((s) => s.words.join(' '))); } catch { return true; }
  return texts.some((t) => DESTRUCTIVE.some((r) => r.test(t)));
}

const SECRET_FILE = /(^|\/)(\.env[^/]*|\.git(\/|$)|\.git-credentials|\.netrc|\.npmrc|id_[^/]*|[^/]*\.(pem|key|p8|p12)|credentials\.json|settings\.local\.json|master[._-]?key[^/]*|restic[^/]*\.(env|pass))$|(^|\/)\.git\//i;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

/** Minimal schema check: required keys and primitive types. @param {any} schema @param {any} args */
function argProblem(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  for (const k of schema.required ?? []) if (args[k] === undefined) return `missing argument ${k}`;
  for (const [k, v] of Object.entries(args)) {
    const t = schema.properties?.[k]?.type;
    if (!t) return `unknown argument ${k}`;
    if (t === 'integer' ? !Number.isInteger(v) : typeof v !== t) return `argument ${k} must be ${t}`;
  }
  return null;
}

/**
 * @param {{ projectDir: string, allowed: string[], env?: Record<string, string | undefined>, keyVars?: string[],
 *           audit?: (r: object) => void, approve?: ((r: { tool: string, command: string }) => Promise<boolean>) | null,
 *           maxOutput?: number, guardDeps?: any, agent?: string, runId?: string,
 *           exec?: (a: { command: string, timeoutMs: number, signal?: AbortSignal }) => Promise<{ ok: boolean, output: string }> }} opts
 *   exec: runs commands elsewhere (the sandbox runner on the server); the guard still decides first.
 */
export function createToolbox(opts) {
  const root = realpathSync(opts.projectDir);
  const env = opts.env ?? process.env;
  const maxOutput = opts.maxOutput ?? 12_000;
  const guardDeps = opts.guardDeps ?? { ...realDeps(root), env: { ...env, HARNESS_AUTONOMOUS: '1' } };
  const allowed = new Set(opts.allowed.filter((n) => TOOL_DEFS[n]));
  /** @type {Record<string, string>} */
  const cmdEnv = {};
  const scrub = new Set([...(opts.keyVars ?? []), 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY', 'NODE_TEST_CONTEXT']);
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !scrub.has(k)) cmdEnv[k] = v;
  cmdEnv.HARNESS_AUTONOMOUS = '1';

  /** Absolute path inside the project, or an error text. Follows symlinks of existing parts. @param {string} p */
  function resolveInside(p) {
    if (typeof p !== 'string' || !p || p.includes('\0')) return { error: 'invalid path' };
    const abs = path.resolve(root, p);
    // lstat, not exists: a dangling symlink "does not exist" but a write would follow it outside.
    const present = (/** @type {string} */ f) => { try { lstatSync(f); return true; } catch { return false; } };
    let probe = abs;
    while (!present(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
    let realProbe;
    try { realProbe = realpathSync(probe); } catch { return { error: `${p} goes through a dangling symlink` }; }
    const real = path.join(realProbe, path.relative(probe, abs));
    const rel = path.relative(root, real);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return { error: `${p} is outside the project` };
    return { abs: real, rel: rel.split(path.sep).join('/') || '.' };
  }

  /** @param {string} text */
  function cap(text) {
    const clean = redact(text);
    return clean.length > maxOutput ? `${clean.slice(0, maxOutput)}\n[... ${clean.length - maxOutput} more characters cut]` : clean;
  }

  /** @type {Record<string, (a: any, ctx: { signal?: AbortSignal }) => Promise<{ ok: boolean, output: string }>>} */
  const impl = {
    async read_file(a) {
      const r = resolveInside(a.path);
      if (r.error || !r.abs) return { ok: false, output: r.error ?? 'invalid path', denied: true };
      if (SECRET_FILE.test(r.rel)) return { ok: false, output: `${r.rel} may hold secrets; it is not readable through tools`, denied: true };
      if (!existsSync(r.abs) || !statSync(r.abs).isFile()) return { ok: false, output: `${r.rel} is not a file` };
      const lines = readFileSync(r.abs, 'utf8').split('\n');
      const from = Math.max(1, a.offset ?? 1);
      const to = a.limit ? from - 1 + a.limit : lines.length;
      return { ok: true, output: lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join('\n') };
    },
    async list_files(a) {
      const r = resolveInside(a.path ?? '.');
      if (r.error || !r.abs) return { ok: false, output: r.error ?? 'invalid path', denied: true };
      const max = Math.min(a.max ?? 500, 2000);
      /** @type {string[]} */
      const out = [];
      const walk = (/** @type {string} */ dir) => {
        for (const e of readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
          if (out.length >= max) return;
          if (SKIP_DIRS.has(e.name) || e.isSymbolicLink()) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full);
          else out.push(path.relative(root, full).split(path.sep).join('/'));
        }
      };
      if (statSync(r.abs).isDirectory()) walk(r.abs); else out.push(r.rel);
      return { ok: true, output: out.join('\n') + (out.length >= max ? `\n[stopped at ${max} files]` : '') };
    },
    async search(a) {
      // A regex runs synchronously and cannot be interrupted: refuse the shapes that backtrack
      // catastrophically and keep the searched lines short.
      if (a.pattern.length > 300 || /\([^)]*[+*}][^)]*\)\s*[+*{]/.test(a.pattern)) return { ok: false, output: 'pattern refused: too long or nested quantifiers (catastrophic backtracking); simplify it' };
      let re;
      try { re = new RegExp(a.pattern); } catch { return { ok: false, output: 'invalid regular expression' }; }
      const r = resolveInside(a.path ?? '.');
      if (r.error || !r.abs) return { ok: false, output: r.error ?? 'invalid path', denied: true };
      /** @type {string[]} */
      const hits = [];
      const visit = (/** @type {string} */ file) => {
        const rel = path.relative(root, file).split(path.sep).join('/');
        if (SECRET_FILE.test(rel) || statSync(file).size > 1_000_000) return;
        const text = readFileSync(file, 'utf8');
        if (text.includes('\0')) return;
        text.split('\n').forEach((l, i) => { if (hits.length < 200 && re.test(l.slice(0, 2000))) hits.push(`${rel}:${i + 1}: ${l.slice(0, 300)}`); });
      };
      const walk = (/** @type {string} */ dir) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (hits.length >= 200 || SKIP_DIRS.has(e.name) || e.isSymbolicLink()) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full); else visit(full);
        }
      };
      if (statSync(r.abs).isDirectory()) walk(r.abs); else visit(r.abs);
      return { ok: true, output: hits.join('\n') || 'no matches' };
    },
    async write_file(a) {
      const r = resolveInside(a.path);
      if (r.error || !r.abs) return { ok: false, output: r.error ?? 'invalid path', denied: true };
      const v = decide({ tool_name: 'Write', tool_input: { file_path: r.abs } }, guardDeps);
      if (!v.allow) return { ok: false, output: `Blocked by the harness guard: ${v.reason}`, denied: true };
      mkdirSync(path.dirname(r.abs), { recursive: true });
      writeFileSync(r.abs, a.content);
      return { ok: true, output: `wrote ${r.rel} (${Buffer.byteLength(a.content)} bytes)` };
    },
    async edit_file(a) {
      const r = resolveInside(a.path);
      if (r.error || !r.abs) return { ok: false, output: r.error ?? 'invalid path', denied: true };
      const v = decide({ tool_name: 'Edit', tool_input: { file_path: r.abs } }, guardDeps);
      if (!v.allow) return { ok: false, output: `Blocked by the harness guard: ${v.reason}`, denied: true };
      if (!existsSync(r.abs)) return { ok: false, output: `${r.rel} does not exist` };
      const text = readFileSync(r.abs, 'utf8');
      const count = text.split(a.old_text).length - 1;
      if (a.old_text === '' || count !== 1) return { ok: false, output: `old_text must occur exactly once in ${r.rel} (found ${count})` };
      writeFileSync(r.abs, text.replace(a.old_text, () => a.new_text));
      return { ok: true, output: `edited ${r.rel}` };
    },
    async run_command(a, ctx) {
      const v = decide({ tool_name: 'Bash', tool_input: { command: a.command }, cwd: root }, guardDeps);
      if (!v.allow) return { ok: false, output: `Blocked by the harness guard: ${v.reason}`, denied: true };
      const timeout = Math.min(a.timeout_ms ?? 300_000, 600_000);
      // Phase 2.1: on the server the command runs in a sandbox runner, not in this process.
      if (opts.exec) {
        const r = await opts.exec({ command: a.command, timeoutMs: timeout, signal: ctx.signal });
        return { ok: r.ok, output: r.output };
      }
      return new Promise((resolve) => {
        const child = spawn('bash', ['-c', a.command], { cwd: root, env: cmdEnv, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        const add = (/** @type {Buffer} */ d) => { if (out.length < maxOutput * 4) out += d.toString('utf8'); };
        child.stdout.on('data', add);
        child.stderr.on('data', add);
        const kill = () => child.kill('SIGTERM');
        const timer = setTimeout(kill, timeout);
        ctx.signal?.addEventListener('abort', kill, { once: true });
        child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, output: `could not start bash: ${e.message}` }); });
        child.on('close', (code, sig) => {
          clearTimeout(timer);
          ctx.signal?.removeEventListener('abort', kill);
          resolve({ ok: code === 0, output: `exit ${code ?? sig}\n${out}` });
        });
      });
    },
  };

  return {
    names: () => [...allowed],
    /** MCP-shaped tool list for the model: only the granted tools. */
    specs: () => [...allowed].map((n) => ({ name: n, description: TOOL_DEFS[n].description, inputSchema: TOOL_DEFS[n].inputSchema })),
    /**
     * Executes one tool call. Never throws: errors come back as { ok: false, output }.
     * @param {string} name @param {any} args @param {{ signal?: AbortSignal }} [ctx]
     * @returns {Promise<{ ok: boolean, output: string, verdict: 'allowed' | 'denied' | 'error' }>}
     */
    async execute(name, args, ctx = {}) {
      const t0 = Date.now();
      /** @type {{ ok: boolean, output: string, verdict: 'allowed' | 'denied' | 'error' }} */
      let res;
      /** @type {'granted'|'refused'|'unavailable'|'error'|undefined} */
      let approval;
      const target = typeof args?.path === 'string' ? args.path : typeof args?.command === 'string' ? args.command.slice(0, 200) : '';
      if (!allowed.has(name)) res = { ok: false, output: TOOL_DEFS[name] ? `tool ${name} is not granted to this agent` : `unknown tool ${name}`, verdict: 'denied' };
      else {
        const problem = argProblem(TOOL_DEFS[name].inputSchema, args);
        if (problem) res = { ok: false, output: `${name}: ${problem}`, verdict: 'denied' };
        else if (name === 'run_command' && isDestructive(args.command)) {
          // Fail closed: only a literal `true` from an approver counts. No approver, false, null,
          // a truthy non-boolean or an approver that throws all mean "not approved".
          approval = 'refused';
          if (typeof opts.approve === 'function') {
            try { if ((await opts.approve({ tool: name, command: args.command })) === true) approval = 'granted'; } catch { approval = 'error'; }
          } else approval = 'unavailable';
          if (approval === 'granted') {
            // Approval never lifts the guard: forbidden actions stay blocked.
            try {
              const r = await impl.run_command(args, ctx);
              res = { ok: r.ok, output: r.output, verdict: r.denied ? 'denied' : 'allowed' };
            } catch (e) {
              res = { ok: false, output: `${name} failed: ${e instanceof Error ? e.message : String(e)}`, verdict: 'error' };
            }
          } else {
            res = { ok: false, output: 'destructive action: needs human approval, which this run cannot give; find a non-destructive way or report it', verdict: 'denied' };
          }
        } else {
          try {
            const r = await impl[name](args, ctx);
            res = { ok: r.ok, output: r.output, verdict: r.denied ? 'denied' : 'allowed' };
          } catch (e) {
            res = { ok: false, output: `${name} failed: ${e instanceof Error ? e.message : String(e)}`, verdict: 'error' };
          }
        }
      }
      res.output = cap(res.output);
      opts.audit?.({ kind: 'tool', runId: opts.runId, agent: opts.agent, tool: name, target, verdict: res.verdict, ...(approval ? { approval } : {}), ok: res.ok, ms: Date.now() - t0, ...(res.ok ? {} : { error: res.output.slice(0, 200) }) });
      return res;
    },
  };
}
