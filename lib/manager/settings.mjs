// @ts-check
/**
 * Settings of the Central AI Manager: `manager.config.json` in the central directory (founder's
 * machine, outside every repository). It has two parts:
 *
 * - `ai`: the Phase 1 AI configuration (providers, policy, routing, limits) in the same format
 *   and with the same validation as `.claude/harness.config.json` (lib/config.mjs).
 * - `manager`: limits of the manager itself.
 *
 * For work in a project the effective AI configuration is the INTERSECTION of the central one
 * and the project's own config: a project can only restrict, never widen (billing AND, provider
 * allowlists intersected, local-only categories united). Global security always wins.
 */
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG, diffFromDefaults, loadConfig, mergeConfig, validateConfig } from '../config.mjs';

export const SETTINGS_FILE = 'manager.config.json';

export const DEFAULT_MANAGER = Object.freeze({
  // Same ceiling as Phase 1 (maxParallelIssues ≤ 3 until a benchmark shows more is safe).
  maxConcurrentTasks: 2,
  maxConcurrentPerProject: 1,
  maxAttempts: 2,
  approvalTtlHours: 24,
  sessionIdleMinutes: 30,
  sessionMaxHours: 12,
  leaseMinutes: 45,
  // Use a model to understand requests and plan; without one (or when it fails) the
  // deterministic parser and templates take over and the reply says so.
  useModelForPlanning: true,
  // Control Center access. null = local mode (http://localhost:<port>, this machine only).
  // An https origin = server mode behind a TLS reverse proxy (Caddy); the WebAuthn RP ID is its
  // host name. Env NORDBRISE_PUBLIC_ORIGIN overrides it.
  publicOrigin: null,
  // Where commands of specialists run. "off": as in Phase 1, on this machine (local mode only).
  // "runner": in a registered sandbox runner (bubblewrap: no network, only the project
  // directory). In server mode commands never run without a sandbox.
  sandbox: 'off',
  // The only directory projects may live in (absolute). Required in server mode, where the
  // manager's own data, keys and system directories must never become a project. Env
  // NORDBRISE_PROJECTS_ROOT overrides it.
  projectsRoot: null,
  // Take the client address from the last X-Forwarded-For hop (only behind the own proxy).
  trustProxy: false,
  // Accept only device-bound credentials (hardware keys); synced passkeys are refused.
  requireDeviceBound: true,
  // New keys only with a Yubico-certified hardware attestation ("yubico"), or attestation
  // recorded but not required ("any", development only).
  attestationPolicy: 'yubico',
  // Optional: only these YubiKey models (AAGUIDs, e.g. "cb69481e-8ff7-4039-93ec-0a2729a154a8").
  // Empty: every YubiKey model whose attestation chains to Yubico.
  allowedAaguids: [],
});

const MANAGER_KEYS = new Set(Object.keys(DEFAULT_MANAGER));

/** An https origin (scheme, host, optional port; no path, no credentials). @param {unknown} v */
export function isPublicOrigin(v) {
  if (typeof v !== 'string') return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && u.origin === v && !u.username && !u.password && /^[a-z0-9.-]+$/.test(u.hostname) && !/^[0-9.]+$/.test(u.hostname);
  } catch { return false; }
}

/**
 * The Control Center's network identity: settings, overridden by NORDBRISE_PUBLIC_ORIGIN and
 * NORDBRISE_TRUST_PROXY. Local mode has no public origin; its WebAuthn RP ID is "localhost".
 * @param {typeof DEFAULT_MANAGER} m @param {Record<string, string | undefined>} env
 * @returns {{ publicOrigin: string | null, rpId: string, trustProxy: boolean, requireDeviceBound: boolean, projectsRoot: string | null, attestationPolicy: 'yubico' | 'any', allowedAaguids: string[] }}
 */
export function accessConfig(m, env) {
  const publicOrigin = env.NORDBRISE_PUBLIC_ORIGIN ? env.NORDBRISE_PUBLIC_ORIGIN.replace(/\/$/, '') : m.publicOrigin;
  if (publicOrigin !== null && !isPublicOrigin(publicOrigin)) throw new Error('NORDBRISE_PUBLIC_ORIGIN must be an https origin without path');
  const trustProxy = env.NORDBRISE_TRUST_PROXY ? env.NORDBRISE_TRUST_PROXY === '1' : m.trustProxy;
  const projectsRoot = env.NORDBRISE_PROJECTS_ROOT || m.projectsRoot || null;
  return { publicOrigin, rpId: publicOrigin ? new URL(publicOrigin).hostname : 'localhost', trustProxy, requireDeviceBound: m.requireDeviceBound, projectsRoot, attestationPolicy: m.attestationPolicy ?? 'yubico', allowedAaguids: m.allowedAaguids ?? [] };
}

/** @param {any} m @returns {string[]} */
export function validateManager(m) {
  /** @type {string[]} */
  const p = [];
  for (const k of Object.keys(m ?? {})) if (!MANAGER_KEYS.has(k)) p.push(`manager: unknown key "${k}"`);
  const int = (/** @type {string} */ k, /** @type {number} */ lo, /** @type {number} */ hi) => {
    if (!Number.isInteger(m[k]) || m[k] < lo || m[k] > hi) p.push(`manager.${k} must be an integer ${lo}..${hi}`);
  };
  int('maxConcurrentTasks', 1, 3);
  int('maxConcurrentPerProject', 1, 3);
  int('maxAttempts', 1, 5);
  int('approvalTtlHours', 1, 24 * 7);
  int('sessionIdleMinutes', 5, 240);
  int('sessionMaxHours', 1, 24);
  int('leaseMinutes', 5, 240);
  if (typeof m.useModelForPlanning !== 'boolean') p.push('manager.useModelForPlanning must be true or false');
  if (m.publicOrigin !== null && !isPublicOrigin(m.publicOrigin)) p.push('manager.publicOrigin must be null or an https origin without path, e.g. "https://nordbrise.example.org"');
  if (typeof m.trustProxy !== 'boolean') p.push('manager.trustProxy must be true or false');
  if (typeof m.requireDeviceBound !== 'boolean') p.push('manager.requireDeviceBound must be true or false');
  if (!['yubico', 'any'].includes(m.attestationPolicy)) p.push('manager.attestationPolicy must be "yubico" or "any"');
  if (!Array.isArray(m.allowedAaguids) || m.allowedAaguids.some((/** @type {unknown} */ x) => typeof x !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x))) p.push('manager.allowedAaguids must be a list of AAGUIDs (8-4-4-4-12 hex)');
  if (!['off', 'runner'].includes(m.sandbox)) p.push('manager.sandbox must be "off" or "runner"');
  if (m.projectsRoot !== null && (typeof m.projectsRoot !== 'string' || !path.isAbsolute(m.projectsRoot) || m.projectsRoot === '/')) p.push('manager.projectsRoot must be null or an absolute directory other than /');
  return p;
}

/**
 * @param {string} dir central directory
 * @returns {{ ai: any, manager: typeof DEFAULT_MANAGER, cloud: any, file: string, exists: boolean }}
 */
export function loadSettings(dir) {
  const file = path.join(dir, SETTINGS_FILE);
  /** @type {any} */
  let user = {};
  const exists = existsSync(file);
  if (exists) {
    try { user = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`${SETTINGS_FILE} is not valid JSON`); }
    for (const k of Object.keys(user)) if (!['version', 'ai', 'manager', 'cloud'].includes(k)) throw new Error(`${SETTINGS_FILE}: unknown key "${k}"`);
  }
  const ai = mergeConfig(DEFAULT_CONFIG, user.ai ?? {});
  const problems = validateConfig(ai);
  const manager = { ...DEFAULT_MANAGER, ...(user.manager ?? {}) };
  problems.push(...validateManager(manager));
  const cloud = mergeCloud(user.cloud);
  problems.push(...validateCloud(cloud));
  if (problems.length) throw new Error(`${SETTINGS_FILE}: ${problems.join('; ')}`);
  return { ai, manager, cloud, file, exists };
}

/**
 * Cloud agents (execution kind A). Off by default: nothing leaves the machine until the owner
 * switches it on, sets a provider up and approves each task with a budget.
 */
export const DEFAULT_CLOUD = Object.freeze({
  enabled: false,
  // Ceiling for the budget of one billed cloud task (USD); each task still names its own budget.
  maxBudgetUsdPerTask: 5,
  // A cloud task running longer is cancelled by the manager.
  maxMinutes: 60,
  // Per provider: anthropic-managed-agents { agentId, environmentId }; github-actions-* { workflow }.
  providers: {},
});

/** @param {any} c */
export function mergeCloud(c) {
  return { ...DEFAULT_CLOUD, ...(c ?? {}), providers: { ...(c?.providers ?? {}) } };
}

/** @param {any} c @returns {string[]} */
export function validateCloud(c) {
  /** @type {string[]} */
  const p = [];
  for (const k of Object.keys(c ?? {})) if (!Object.hasOwn(DEFAULT_CLOUD, k)) p.push(`cloud: unknown key "${k}"`);
  if (typeof c.enabled !== 'boolean') p.push('cloud.enabled must be true or false');
  if (typeof c.maxBudgetUsdPerTask !== 'number' || !(c.maxBudgetUsdPerTask > 0) || c.maxBudgetUsdPerTask > 1000) p.push('cloud.maxBudgetUsdPerTask must be a number 0..1000');
  if (!Number.isInteger(c.maxMinutes) || c.maxMinutes < 5 || c.maxMinutes > 360) p.push('cloud.maxMinutes must be an integer 5..360');
  for (const [id, v] of Object.entries(c.providers ?? {})) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) { p.push(`cloud.providers.${id} must be an object`); continue; }
    for (const [k, x] of Object.entries(v)) {
      if (!['agentId', 'environmentId', 'workflow'].includes(k)) p.push(`cloud.providers.${id}: unknown key "${k}"`);
      else if (typeof x !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(x)) p.push(`cloud.providers.${id}.${k} must be a plain id or file name`);
    }
  }
  return p;
}

/** @param {string} dir @param {{ ai?: any, manager?: any, cloud?: any }} s */
export function saveSettings(dir, s) {
  const ai = mergeConfig(DEFAULT_CONFIG, s.ai ?? {});
  const problems = [...validateConfig(ai), ...validateManager({ ...DEFAULT_MANAGER, ...(s.manager ?? {}) }), ...(s.cloud ? validateCloud(mergeCloud(s.cloud)) : [])];
  if (problems.length) throw new Error(problems.join('; '));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, SETTINGS_FILE);
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ version: 1, ...s }, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  return file;
}

/** @param {string[] | undefined} a @param {string[] | undefined} b */
const intersect = (a, b) => (a ?? []).filter((x) => (b ?? []).includes(x));

/**
 * Central ∩ project. Provider definitions (endpoints, models) come from the central config; the
 * project can switch providers off, narrow allowlists, add local-only categories and lower limits.
 * @param {any} central @param {any} project
 */
export function effectiveConfig(central, project) {
  const out = mergeConfig(central, {});
  out.policy.allowBilledApi = central.policy.allowBilledApi === true && project.policy.allowBilledApi === true;
  out.policy.providerAllowlist = intersect(central.policy.providerAllowlist, project.policy.providerAllowlist);
  /** @type {Record<string, string[]>} */
  const models = { ...central.policy.modelAllowlist };
  for (const [p, list] of Object.entries(project.policy.modelAllowlist ?? {})) {
    models[p] = Array.isArray(models[p]) ? intersect(models[p], /** @type {string[]} */ (list)) : [.../** @type {string[]} */ (list)];
  }
  out.policy.modelAllowlist = models;
  out.policy.localOnlyCategories = [...new Set([...central.policy.localOnlyCategories, ...project.policy.localOnlyCategories])];
  out.policy.requireApprovalForDestructive = true;
  // Whether a provider is installed and switched on is the central machine's business; a project
  // can still switch one off explicitly (its own config differs from the defaults there).
  const own = diffFromDefaults(project);
  for (const [name, p] of Object.entries(out.providers)) {
    if (own.providers?.[name]?.enabled === false) /** @type {any} */ (p).enabled = false;
  }
  for (const k of Object.keys(out.limits)) out.limits[k] = Math.min(central.limits[k], project.limits?.[k] ?? central.limits[k]);
  out.harness.maxParallelIssues = Math.min(central.harness.maxParallelIssues, project.harness?.maxParallelIssues ?? 3);
  return out;
}

/**
 * Reads a file only if it lies inside the project without passing through a symlink. The sandbox runner can write in a
 * released project: a symlink there must not make the manager read its own data or key.
 * @param {string} projectDir @returns {(f: string) => string | null}
 */
export function readInside(projectDir) {
  return (f) => {
    const rel = path.relative(projectDir, f);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${f} is not inside the project; refused`);
    // Each component opened with O_NOFOLLOW through its parent's descriptor (Linux), so no symlink
    // and no swap of a directory can lead out of the project; O_NONBLOCK and a regular-file check
    // so a planted FIFO or device cannot block the manager; a size cap.
    const viaFd = existsSync('/proc/self/fd');
    const parts = rel.split(path.sep);
    let fd = openSync(projectDir, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      for (let i = 0; i < parts.length; i++) {
        const last = i === parts.length - 1;
        const at = viaFd ? `/proc/self/fd/${fd}/${parts[i]}` : path.join(projectDir, ...parts.slice(0, i + 1));
        let next;
        try { next = openSync(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (last ? 0 : constants.O_DIRECTORY)); } catch (e) {
          const code = /** @type {any} */ (e).code;
          if (code === 'ENOENT') return null;
          if (code === 'ELOOP' || code === 'ENOTDIR') throw new Error(`${rel} is or passes through a symlink; refused`);
          throw e;
        }
        closeSync(fd); fd = next;
      }
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error(`${rel} is not a regular file; refused`);
      if (st.size > 1024 * 1024) throw new Error(`${rel} is larger than 1 MB; refused`);
      return readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  };
}

/**
 * The project's own AI config (lib/config.mjs loadConfig: defaults when the project has none).
 * A broken project config falls back to the most restrictive choice: nothing allowed.
 * @param {string} projectDir @param {Record<string, string | undefined>} env
 */
export function projectAiConfig(projectDir, env) {
  try {
    return { config: loadConfig(projectDir, { env: { ...env, HARNESS_AUTONOMOUS: undefined }, readFile: readInside(projectDir) }).config, error: null };
  } catch (e) {
    const closed = mergeConfig(DEFAULT_CONFIG, { policy: { providerAllowlist: [] } });
    return { config: closed, error: e instanceof Error ? e.message : String(e) };
  }
}
