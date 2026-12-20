// @ts-check
/**
 * The one central configuration of the AI layer: `.claude/harness.config.json` in the project.
 * It sits under `.claude/`, so it is a rule file: agents never change it (guard, CI guardrails,
 * CODEOWNERS); only the founder does, by hand or through the Control Center (bin/ai.mjs), which
 * refuses to write in autonomous runs. Without the file the defaults below apply, and they keep
 * today's behaviour: Claude Code on the subscription, every billed API off.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { registerSecret } from './providers/base.mjs';

export const CONFIG_FILE = '.claude/harness.config.json';
export const TIERS = /** @type {const} */ (['fast', 'balanced', 'strong']);
export const CATEGORIES = /** @type {const} */ ([
  'architecture', 'research', 'coding', 'bugfix', 'refactor', 'review', 'security', 'testing', 'docs', 'maintenance',
]);
export const PRIORITIES = /** @type {const} */ (['balanced', 'quality', 'speed', 'cost']);
export const PROVIDER_TYPES = /** @type {const} */ (['claude-cli', 'codex-cli', 'anthropic', 'openai-compatible', 'gemini', 'ollama']);
export const RUNTIMES = /** @type {const} */ (['claude-code', 'generic']);
export const AGENTS = /** @type {const} */ (['planner', 'implementer', 'reviewer', 'security-reviewer']);

/** @param {any} v */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @template T @param {T} v @returns {T} */
const clone = (v) => JSON.parse(JSON.stringify(v));

/**
 * Defaults. API providers list no models: model ids change often, so the founder lists the ones
 * he wants (`node bin/ai.mjs providers models <name>` shows what a provider offers). The
 * subscription models are Claude Code aliases, not pinned versions; `inherit` is the session's
 * default model, exactly what the orchestrator used before (no `model` on the dispatch).
 */
export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  harness: { maxParallelIssues: 3 },
  policy: {
    // Hard limit 1 (regeln.md): cost is always zero. Billed APIs stay off until the founder
    // changes this AND the hard limit; the code never flips it.
    allowBilledApi: false,
    // Providers that may receive project data (prompts, code, diffs). Fallback never leaves it.
    providerAllowlist: ['claude', 'ollama'],
    // provider -> allowed model ids; a provider missing here allows its configured models.
    modelAllowlist: {},
    // Task categories whose data must stay on this machine (only data: 'local' providers).
    localOnlyCategories: [],
    requireApprovalForDestructive: true,
  },
  providers: {
    claude: {
      type: 'claude-cli', enabled: true, billing: 'subscription', data: 'external', command: 'claude',
      models: [
        { id: 'inherit', tier: 'strong', note: 'session default model' },
        { id: 'sonnet', tier: 'balanced' },
        { id: 'haiku', tier: 'fast' },
      ],
    },
    anthropic: { type: 'anthropic', enabled: false, billing: 'api', data: 'external', baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_API_KEY', models: [] },
    openai: { type: 'openai-compatible', enabled: false, billing: 'api', data: 'external', baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', models: [] },
    xai: { type: 'openai-compatible', enabled: false, billing: 'api', data: 'external', baseUrl: 'https://api.x.ai/v1', apiKeyEnv: 'XAI_API_KEY', models: [] },
    google: { type: 'gemini', enabled: false, billing: 'api', data: 'external', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY', models: [] },
    deepseek: { type: 'openai-compatible', enabled: false, billing: 'api', data: 'external', baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY', structuredOutput: 'json', models: [] },
    // Codex CLI on a ChatGPT plan, as a pure model (lib/providers/codex-cli.mjs). Off and not on the
    // allowlist: hard limit 1 names only the Claude subscription. Models: add e.g. { id: 'default', tier: 'strong' }.
    codex: { type: 'codex-cli', enabled: false, billing: 'subscription', data: 'external', command: 'codex', models: [] },
    ollama: { type: 'ollama', enabled: false, billing: 'free', data: 'local', baseUrl: 'http://127.0.0.1:11434', models: [] },
  },
  agents: {
    planner: { enabled: true, runtime: 'claude-code', provider: 'auto', model: 'auto', category: 'architecture' },
    implementer: { enabled: true, runtime: 'claude-code', provider: 'auto', model: 'auto', category: 'coding' },
    reviewer: { enabled: true, runtime: 'claude-code', provider: 'auto', model: 'auto', category: 'review' },
    // Security review is never downgraded (performance.md): the strong tier only.
    'security-reviewer': { enabled: true, runtime: 'claude-code', provider: 'auto', model: 'auto', category: 'security', minTier: 'strong' },
  },
  routing: {
    mode: 'auto',
    priority: 'balanced',
    // Fast lane (Dependabot patch/minor, docs only, simple maintenance): the tier used there.
    fastLaneTier: 'balanced',
    maxCostPerTaskUsd: null,
    // Measured history replaces the tier priors only from this many runs on.
    minSamples: 5,
    categories: {},
    fallback: { enabled: true, maxRetries: 2 },
  },
  limits: { maxTurns: 40, taskTimeoutMs: 1_800_000, requestTimeoutMs: 300_000, toolOutputChars: 12_000 },
});

const TOP_KEYS = new Set(['version', 'harness', 'policy', 'providers', 'agents', 'routing', 'limits']);
const PROVIDER_KEYS = new Set(['type', 'enabled', 'billing', 'data', 'baseUrl', 'apiKeyEnv', 'command', 'models', 'structuredOutput', 'headers', 'timeoutMs', 'label']);
const MODEL_KEYS = new Set(['id', 'tier', 'contextWindow', 'price', 'tools', 'structuredOutput', 'note']);
const AGENT_KEYS = new Set(['enabled', 'runtime', 'provider', 'model', 'category', 'minTier', 'tools', 'maxTurns', 'timeoutMs']);

/**
 * Validates a merged config. Returns the list of problems (empty: valid). Strict on known
 * sections so that a typo does not silently fall back to a default.
 * @param {any} c @returns {string[]}
 */
export function validateConfig(c) {
  /** @type {string[]} */
  const p = [];
  if (!isObject(c)) return ['config is not a JSON object'];
  for (const k of Object.keys(c)) if (!TOP_KEYS.has(k)) p.push(`unknown key "${k}"`);
  if (c.version !== 1) p.push('version must be 1');
  const n = c.harness?.maxParallelIssues;
  if (!Number.isInteger(n) || n < 1 || n > 3) p.push('harness.maxParallelIssues must be 1..3 (raise only after a benchmark shows it is safe)');
  const pol = c.policy;
  if (!isObject(pol)) p.push('policy must be an object');
  else {
    if (typeof pol.allowBilledApi !== 'boolean') p.push('policy.allowBilledApi must be true or false');
    if (!Array.isArray(pol.providerAllowlist) || pol.providerAllowlist.some((/** @type {unknown} */ x) => typeof x !== 'string')) p.push('policy.providerAllowlist must be a list of provider names');
    if (!isObject(pol.modelAllowlist) || Object.values(pol.modelAllowlist).some((l) => !Array.isArray(l))) p.push('policy.modelAllowlist must map provider names to lists');
    if (!Array.isArray(pol.localOnlyCategories) || pol.localOnlyCategories.some((/** @type {any} */ x) => !CATEGORIES.includes(x))) p.push(`policy.localOnlyCategories may hold only ${CATEGORIES.join(', ')}`);
    if (pol.requireApprovalForDestructive !== true) p.push('policy.requireApprovalForDestructive cannot be switched off');
  }
  if (!isObject(c.providers)) p.push('providers must be an object');
  else {
    for (const [name, pr] of Object.entries(c.providers)) {
      const at = `providers.${name}`;
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) p.push(`${at}: name must be lowercase letters, digits or -`);
      if (!isObject(pr)) { p.push(`${at} must be an object`); continue; }
      for (const k of Object.keys(pr)) if (!PROVIDER_KEYS.has(k)) p.push(`${at}: unknown key "${k}"`);
      if (!PROVIDER_TYPES.includes(pr.type)) p.push(`${at}.type must be one of ${PROVIDER_TYPES.join(', ')}`);
      if (typeof pr.enabled !== 'boolean') p.push(`${at}.enabled must be true or false`);
      if (!['subscription', 'api', 'free'].includes(pr.billing)) p.push(`${at}.billing must be subscription, api or free`);
      if (!['local', 'external'].includes(pr.data)) p.push(`${at}.data must be local or external`);
      // Billing and data class are checked against where the provider is, not taken on trust:
      // only a loopback endpoint can be local or free.
      const loopback = typeof pr.baseUrl === 'string' && isLoopbackUrl(pr.baseUrl);
      if (pr.type === 'claude-cli') {
        if (pr.billing !== 'subscription') p.push(`${at}: the Claude CLI provider is the subscription; use type "anthropic" for the billed API`);
        if (pr.data !== 'external') p.push(`${at}: the Claude CLI sends data to Anthropic; data must be "external"`);
      } else if (pr.type === 'codex-cli') {
        // The adapter refuses any login but the ChatGPT plan, so this class is checked at runtime too.
        if (pr.billing !== 'subscription') p.push(`${at}: the Codex CLI provider runs only on a ChatGPT plan login; use type "openai-compatible" for the billed API`);
        if (pr.data !== 'external') p.push(`${at}: the Codex CLI sends data to OpenAI; data must be "external"`);
      } else if (PROVIDER_TYPES.includes(pr.type)) {
        if (pr.data === 'local' && !loopback) p.push(`${at}: data "local" needs a loopback baseUrl (127.0.0.1, ::1 or localhost)`);
        if (pr.billing !== 'api' && !loopback) p.push(`${at}: a remote API is billed; billing must be "api" unless baseUrl is a loopback address`);
        if (pr.billing === 'subscription') p.push(`${at}: billing "subscription" is only for the Claude and Codex CLIs`);
      }
      if (pr.baseUrl !== undefined && !isHttpUrl(pr.baseUrl)) p.push(`${at}.baseUrl must be an http(s) URL without credentials`);
      if (pr.baseUrl !== undefined && /^http:/i.test(pr.baseUrl) && !isLoopbackUrl(pr.baseUrl)) p.push(`${at}.baseUrl must use https unless it is a loopback address`);
      // Only provider-key variables: a name like GH_TOKEN would send another secret to baseUrl.
      if (pr.apiKeyEnv !== undefined && !/^[A-Z][A-Z0-9_]{0,55}_API_KEY$/.test(pr.apiKeyEnv)) p.push(`${at}.apiKeyEnv must be a provider key variable ending in _API_KEY`);
      if (pr.billing === 'api' && pr.apiKeyEnv === undefined) p.push(`${at}: billed providers need apiKeyEnv`);
      if (pr.command !== undefined && !/^[\w./-]+$/.test(pr.command)) p.push(`${at}.command must be a plain program name or path`);
      if (pr.structuredOutput !== undefined && !['schema', 'json', 'none'].includes(pr.structuredOutput)) p.push(`${at}.structuredOutput must be schema, json or none`);
      if (pr.headers !== undefined && (!isObject(pr.headers) || Object.keys(pr.headers).some((h) => /authorization|api-key|cookie/i.test(h)))) p.push(`${at}.headers must not carry credentials (use apiKeyEnv)`);
      if (!Array.isArray(pr.models)) { p.push(`${at}.models must be a list`); continue; }
      const seen = new Set();
      for (const m of pr.models) {
        if (!isObject(m) || typeof m.id !== 'string' || !m.id) { p.push(`${at}.models: every model needs an id`); continue; }
        for (const k of Object.keys(m)) if (!MODEL_KEYS.has(k)) p.push(`${at}.models.${m.id}: unknown key "${k}"`);
        if (seen.has(m.id)) p.push(`${at}.models: ${m.id} is listed twice`);
        seen.add(m.id);
        if (!TIERS.includes(m.tier)) p.push(`${at}.models.${m.id}.tier must be ${TIERS.join(', ')}`);
        if (m.price !== undefined && !(isObject(m.price) && typeof m.price.input === 'number' && typeof m.price.output === 'number')) p.push(`${at}.models.${m.id}.price must be {input, output} in USD per million tokens`);
      }
    }
    for (const name of pol?.providerAllowlist ?? []) if (!c.providers[name]) p.push(`policy.providerAllowlist names unknown provider ${name}`);
  }
  if (!isObject(c.agents)) p.push('agents must be an object');
  else {
    for (const [name, a] of Object.entries(c.agents)) {
      const at = `agents.${name}`;
      if (!isObject(a)) { p.push(`${at} must be an object`); continue; }
      for (const k of Object.keys(a)) if (!AGENT_KEYS.has(k)) p.push(`${at}: unknown key "${k}"`);
      if (!RUNTIMES.includes(a.runtime)) p.push(`${at}.runtime must be ${RUNTIMES.join(' or ')}`);
      if (a.provider !== 'auto' && !c.providers?.[a.provider]) p.push(`${at}.provider must be auto or a configured provider`);
      if (typeof a.model !== 'string' || !a.model) p.push(`${at}.model must be auto or a model id`);
      if (a.category !== undefined && !CATEGORIES.includes(a.category)) p.push(`${at}.category must be one of ${CATEGORIES.join(', ')}`);
      if (a.minTier !== undefined && !TIERS.includes(a.minTier)) p.push(`${at}.minTier must be ${TIERS.join(', ')}`);
      if (a.tools !== undefined && (!Array.isArray(a.tools) || a.tools.some((/** @type {unknown} */ t) => typeof t !== 'string'))) p.push(`${at}.tools must be a list of tool names`);
      if (a.runtime === 'claude-code' && a.provider !== 'auto' && c.providers?.[a.provider]?.type !== 'claude-cli') {
        p.push(`${at}: the claude-code runtime runs Claude models only; use runtime "generic" for ${a.provider}`);
      }
    }
    if (c.agents['security-reviewer'] && c.agents['security-reviewer'].minTier !== 'strong') p.push('agents.security-reviewer.minTier must stay strong (security is never downgraded)');
    if (c.agents['security-reviewer'] && c.agents['security-reviewer'].enabled !== true) p.push('agents.security-reviewer cannot be disabled (security review is never skipped)');
  }
  const r = c.routing;
  if (!isObject(r)) p.push('routing must be an object');
  else {
    if (!['auto', 'manual'].includes(r.mode)) p.push('routing.mode must be auto or manual');
    if (!PRIORITIES.includes(r.priority)) p.push(`routing.priority must be ${PRIORITIES.join(', ')}`);
    if (!TIERS.includes(r.fastLaneTier)) p.push(`routing.fastLaneTier must be ${TIERS.join(', ')}`);
    if (r.maxCostPerTaskUsd !== null && !(typeof r.maxCostPerTaskUsd === 'number' && r.maxCostPerTaskUsd >= 0)) p.push('routing.maxCostPerTaskUsd must be null or a number >= 0');
    if (!Number.isInteger(r.minSamples) || r.minSamples < 1) p.push('routing.minSamples must be an integer >= 1');
    if (!isObject(r.categories)) p.push('routing.categories must be an object');
    else for (const [cat, o] of Object.entries(r.categories)) {
      if (!CATEGORIES.includes(/** @type {any} */ (cat))) p.push(`routing.categories: unknown category ${cat}`);
      if (!isObject(o) || (o.tier !== undefined && !TIERS.includes(o.tier)) || (o.provider !== undefined && !c.providers?.[o.provider])) p.push(`routing.categories.${cat} must be {tier?, provider?, model?} with known values`);
      // Any agent can get any category, so a category pin must work on every agent's runtime.
      else if (o.provider !== undefined && c.providers[o.provider]?.type !== 'claude-cli' && isObject(c.agents)) {
        const cc = Object.entries(c.agents).filter(([, a]) => isObject(a) && a.enabled !== false && a.runtime === 'claude-code').map(([n]) => n);
        if (cc.length) p.push(`routing.categories.${cat}.provider ${o.provider} cannot run on the claude-code runtime of ${cc.join(', ')}; set those agents to runtime "generic" or pin the agents instead`);
      }
    }
    if (!isObject(r.fallback) || typeof r.fallback.enabled !== 'boolean' || !Number.isInteger(r.fallback.maxRetries) || r.fallback.maxRetries < 0 || r.fallback.maxRetries > 5) {
      p.push('routing.fallback must be {enabled: boolean, maxRetries: 0..5}');
    }
  }
  const l = c.limits;
  if (!isObject(l) || !['maxTurns', 'taskTimeoutMs', 'requestTimeoutMs', 'toolOutputChars'].every((k) => Number.isInteger(l[k]) && l[k] > 0)) p.push('limits must hold positive integers maxTurns, taskTimeoutMs, requestTimeoutMs, toolOutputChars');
  return p;
}

/** @param {string} u */
export function isHttpUrl(u) {
  try {
    const url = new URL(u);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
  } catch { return false; }
}
/** @param {string} u */
export function isLoopbackUrl(u) {
  try { return ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(u).hostname); } catch { return false; }
}

/**
 * Deep merge of a user config over the defaults: objects merge, lists and scalars replace.
 * A provider block the user adds without a type is an error later (validateConfig).
 * @param {any} base @param {any} over
 */
export function mergeConfig(base, over) {
  if (!isObject(over)) return clone(base);
  const out = clone(base);
  for (const [k, v] of Object.entries(over)) {
    out[k] = isObject(v) && isObject(out[k]) ? mergeConfig(out[k], v) : clone(v);
  }
  return out;
}

/**
 * Loads and validates the config. In an autonomous run (HARNESS_AUTONOMOUS=1) the file comes
 * from origin/main, i.e. as the founder merged it, never from the working tree: an agent's script
 * could have changed the working copy (billed providers, a foreign baseUrl). Without origin/main
 * or without the file there, the defaults apply.
 * @param {string} projectDir
 * @param {{ readFile?: (f: string) => string | null, env?: Record<string, string | undefined>, gitShow?: (dir: string, spec: string) => string | null }} [deps]
 * @returns {{ config: any, file: string, exists: boolean, source: 'working tree' | 'origin/main', workingCopyDiffers: boolean }}
 */
export function loadConfig(projectDir, deps = {}) {
  const file = path.join(projectDir, CONFIG_FILE);
  const read = deps.readFile ?? ((f) => (existsSync(f) ? readFileSync(f, 'utf8') : null));
  const autonomous = (deps.env ?? process.env).HARNESS_AUTONOMOUS === '1';
  const local = read(file);
  const text = autonomous ? (deps.gitShow ?? gitShow)(projectDir, `origin/main:${CONFIG_FILE}`) : local;
  let user = {};
  if (text !== null) {
    try { user = JSON.parse(text); } catch { throw new Error(`${CONFIG_FILE} is not valid JSON`); }
    if (!isObject(user)) throw new Error(`${CONFIG_FILE} is not a JSON object`);
  }
  const config = mergeConfig(DEFAULT_CONFIG, user);
  const problems = validateConfig(config);
  if (problems.length) throw new Error(`${CONFIG_FILE}: ${problems.join('; ')}`);
  return { config, file, exists: text !== null, source: autonomous ? 'origin/main' : 'working tree', workingCopyDiffers: autonomous && local !== text };
}

/** A file as committed at `spec` (rev:path), or null when git, the ref or the file is missing. @param {string} dir @param {string} spec */
function gitShow(dir, spec) {
  try { return execFileSync('git', ['show', spec], { cwd: dir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
}

/**
 * The user part of a config, i.e. what differs from the defaults (keeps the file small).
 * @param {any} config @param {any} [base]
 */
export function diffFromDefaults(config, base = DEFAULT_CONFIG) {
  if (!isObject(config)) return config;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(config)) {
    if (!isObject(base) || !(k in base)) { out[k] = clone(v); continue; }
    if (isObject(v) && isObject(base[k])) {
      const d = diffFromDefaults(v, base[k]);
      if (Object.keys(d).length) out[k] = d;
    } else if (JSON.stringify(v) !== JSON.stringify(base[k])) out[k] = clone(v);
  }
  return out;
}

/**
 * Writes the config atomically (validate first, temp file, rename). Refused in autonomous runs:
 * the file is a rule file, only the founder changes it.
 * @param {string} projectDir @param {any} config @param {Record<string, string | undefined>} env
 */
export function saveConfig(projectDir, config, env = process.env) {
  if (env.HARNESS_AUTONOMOUS === '1') throw new Error(`${CONFIG_FILE} is a rule file; agents never change it`);
  const problems = validateConfig(config);
  if (problems.length) throw new Error(`refusing to save an invalid config: ${problems.join('; ')}`);
  const file = path.join(projectDir, CONFIG_FILE);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, ...diffFromDefaults(config) }, null, 2)}\n`);
  renameSync(tmp, file);
  return file;
}

// --- credentials ---------------------------------------------------------------------------------

/** Local credential store for the founder's own machine, outside every repository, mode 0600. */
export function credentialsFile(env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), '.config');
  return path.join(base, 'nordbrise-harness', 'credentials.json');
}

/**
 * The API key of a provider: the environment variable first; the local credential file only
 * outside autonomous runs (cloud runs get keys only as environment secrets). Never logged: the
 * value is registered for redaction.
 * @param {any} providerCfg
 * @param {{ env?: Record<string, string | undefined>, readFile?: (f: string) => string | null, name?: string }} [opts]
 * @returns {{ value: string | null, source: 'env' | 'file' | null }}
 */
export function resolveCredential(providerCfg, opts = {}) {
  const env = opts.env ?? process.env;
  if (!providerCfg.apiKeyEnv) return { value: null, source: null };
  const fromEnv = env[providerCfg.apiKeyEnv];
  if (fromEnv) { registerSecret(fromEnv); return { value: fromEnv, source: 'env' }; }
  if (env.HARNESS_AUTONOMOUS === '1' || !opts.name) return { value: null, source: null };
  const read = opts.readFile ?? ((f) => (existsSync(f) ? readFileSync(f, 'utf8') : null));
  const text = read(credentialsFile(env));
  if (!text) return { value: null, source: null };
  try {
    const v = JSON.parse(text)?.[opts.name];
    if (typeof v === 'string' && v) { registerSecret(v); return { value: v, source: 'file' }; }
  } catch { /* unreadable store: treat as empty */ }
  return { value: null, source: null };
}

/**
 * Stores or removes a key in the local credential store (0600). Refused in autonomous runs.
 * @param {string} name @param {string | null} value @param {Record<string, string | undefined>} [env]
 */
export function storeCredential(name, value, env = process.env) {
  if (env.HARNESS_AUTONOMOUS === '1') throw new Error('credentials are managed only by the founder, never in autonomous runs');
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error('invalid provider name');
  const file = credentialsFile(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  /** @type {Record<string, string>} */
  let all = {};
  if (existsSync(file)) { try { all = JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { all = {}; } }
  if (value === null) delete all[name];
  else { if (typeof value !== 'string' || value.length < 8 || /\s/.test(value)) throw new Error('that does not look like an API key'); all[name] = value; }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
