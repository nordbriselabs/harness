// @ts-check
/**
 * Schema versions, migrations, backup and restore of the central directory.
 *
 * Schema version (schema.json in the central directory):
 *   1  Phase 2: passphrase sign-in (auth.json)
 *   2  Phase 2.1: WebAuthn people and keys, cloud tasks, runners, encrypted secrets
 * openManager migrates forward on start; a directory written by a NEWER version is refused (no
 * silent downgrade). Before a migration that changes files, a backup is written next to it.
 *
 * Backups are plain tar.gz archives made with the system `tar` (a standard format, readable
 * without NORDbrise). They contain the records, the audit log and the settings, but NOT the
 * master key (master.key) or lock directories: the encrypted secrets in a backup are useless
 * without the key, which is backed up separately and offline (docs/OPERATIONS.md). Restore
 * unpacks into a new directory, checks it, and only then swaps it in; the previous state stays
 * as <dir>.before-restore-<time>.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const SCHEMA_VERSION = 2;
const SCHEMA_FILE = 'schema.json';

/** @param {string} dir */
export function schemaVersion(dir) {
  const f = path.join(dir, SCHEMA_FILE);
  if (existsSync(f)) {
    const v = JSON.parse(readFileSync(f, 'utf8')).version;
    if (!Number.isInteger(v) || v < 1) throw new Error(`${SCHEMA_FILE} is damaged`);
    return v;
  }
  // No schema file: a fresh directory, or one written by Phase 2 (it has records or auth.json).
  const used = existsSync(dir) && readdirSync(dir).some((n) => n === 'auth.json' || n === 'events.jsonl' || n === 'projects' || n === 'tasks');
  return used ? 1 : 0;
}

/**
 * Brings the directory to SCHEMA_VERSION. Returns what was done.
 * @param {string} dir @param {{ record?: (type: string, data: any) => void, now?: () => number }} [o]
 */
export function migrate(dir, o = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const from = schemaVersion(dir);
  if (from > SCHEMA_VERSION) throw new Error(`the central directory was written by a newer version (schema ${from}, this one knows ${SCHEMA_VERSION}); update the code instead of downgrading`);
  /** @type {string[]} */
  const steps = [];
  let backupFile = null;
  if (from === 1) {
    // 1 → 2: the passphrase sign-in is gone. Its hash is removed so no stale credential stays on
    // disk; WebAuthn people are set up with `admin init`. Nothing else changes (new collections
    // are created on first use).
    if (existsSync(path.join(dir, 'auth.json'))) {
      backupFile = tarAvailable() ? backup(dir, path.join(dir, '..', `central-before-schema-2-${stamp(o.now)}.tar.gz`)).file : null;
      rmSync(path.join(dir, 'auth.json'), { force: true });
      steps.push('removed the Phase 2 passphrase hash (auth.json); set up hardware keys with "admin init"');
    }
  }
  if (from !== SCHEMA_VERSION) {
    writeFileSync(path.join(dir, `${SCHEMA_FILE}.tmp`), `${JSON.stringify({ version: SCHEMA_VERSION }, null, 2)}\n`, { mode: 0o600 });
    renameSync(path.join(dir, `${SCHEMA_FILE}.tmp`), path.join(dir, SCHEMA_FILE));
    if (from > 0) o.record?.('maintenance.migrated', { from, to: SCHEMA_VERSION, steps, backup: backupFile });
  }
  return { from, to: SCHEMA_VERSION, steps, backup: backupFile };
}

const stamp = (/** @type {(() => number) | undefined} */ now) => new Date((now ?? Date.now)()).toISOString().replace(/[:.]/g, '-');
export const tarAvailable = () => !spawnSync('tar', ['--version'], { stdio: 'ignore' }).error;

/**
 * Writes a tar.gz of the central directory without the master key and locks.
 * @param {string} dir @param {string} file
 */
export function backup(dir, file) {
  if (!existsSync(path.join(dir))) throw new Error(`${dir} does not exist`);
  const out = path.resolve(file);
  if (out.startsWith(`${path.resolve(dir)}${path.sep}`)) throw new Error('the backup file must be outside the central directory');
  mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  const r = spawnSync('tar', ['-czf', out, '--exclude=./master.key', '--exclude=*.lock', '--exclude=*.tmp', '-C', dir, '.'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`tar failed: ${r.error?.message ?? r.stderr}`);
  chmodSync(out, 0o600);
  return { file: out, bytes: statSync(out).size };
}

/**
 * Restores a backup into `dir`: unpack to a new directory, check it, then swap.
 * @param {string} file @param {string} dir @param {{ now?: () => number }} [o]
 */
export function restore(file, dir, o = {}) {
  const src = path.resolve(file);
  if (!existsSync(src)) throw new Error(`${file} not found`);
  const list = spawnSync('tar', ['-tzf', src], { encoding: 'utf8' });
  if (list.status !== 0) throw new Error('not a readable tar.gz archive');
  for (const n of list.stdout.split('\n').filter(Boolean)) {
    if (n.startsWith('/') || n.split('/').includes('..')) throw new Error(`unsafe path in the archive: ${n}`);
  }
  const target = path.resolve(dir);
  const staging = `${target}.restore-${stamp(o.now)}`;
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const r = spawnSync('tar', ['-xzf', src, '-C', staging, '--no-same-owner', '--no-same-permissions'], { encoding: 'utf8' });
  if (r.status !== 0) { rmSync(staging, { recursive: true, force: true }); throw new Error(`tar failed: ${r.stderr}`); }
  const v = schemaVersion(staging);
  if (v === 0 || v > SCHEMA_VERSION) { rmSync(staging, { recursive: true, force: true }); throw new Error(v === 0 ? 'the archive holds no manager data' : `the archive is from a newer version (schema ${v})`); }
  let previous = null;
  if (existsSync(target)) {
    previous = `${target}.before-restore-${stamp(o.now)}`;
    renameSync(target, previous);
    // The master key is not in backups: keep using the current one.
    if (existsSync(path.join(previous, 'master.key'))) writeFileSync(path.join(staging, 'master.key'), readFileSync(path.join(previous, 'master.key')), { mode: 0o600 });
  }
  renameSync(staging, target);
  return { dir: target, previous, schema: v };
}

/**
 * Checks for server mode (run after installing and after every update). Read-only.
 * @param {Record<string, string | undefined>} env
 */
export async function selfCheck(env) {
  const { loadSettings, accessConfig } = await import('./settings.mjs');
  const { centralDir, openRepository } = await import('./repository.mjs');
  const { users, activeCredentials } = await import('./identity.mjs');
  const dir = centralDir(env);
  /** @type {{ check: string, ok: boolean, detail: string }[]} */
  const checks = [];
  const add = (/** @type {string} */ check, /** @type {boolean} */ ok, /** @type {string} */ detail) => checks.push({ check, ok, detail });
  const s = loadSettings(dir);
  let access = null;
  try { access = accessConfig(s.manager, env); add('public origin', Boolean(access.publicOrigin), access.publicOrigin ?? 'not set (local mode only)'); } catch (e) { add('public origin', false, String(e instanceof Error ? e.message : e)); }
  const sandbox = env.NORDBRISE_SANDBOX ?? s.manager.sandbox;
  add('commands only in the sandbox', sandbox === 'runner', `sandbox = ${sandbox} (NORDBRISE_SANDBOX or manager.sandbox)`);
  const kf = env.NORDBRISE_MASTER_KEY_FILE;
  if (kf) {
    let ok = false; let detail = kf;
    try { const st = statSync(kf); ok = (st.mode & 0o077) === 0 || kf.startsWith('/run/secrets/'); detail = ok ? `${kf} (not readable by others)` : `${kf} is readable by group or others`; } catch { detail = `${kf} not readable`; }
    // The data volume is the parent of the central directory (it also holds the backups).
    const real = (/** @type {string} */ x) => { try { return realpathSync(x); } catch { return path.resolve(x); } };
    const rel = path.relative(real(path.dirname(dir)), real(kf));
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) { ok = false; detail = `${kf} lies inside the data volume ${path.dirname(dir)} (it would be in backups and snapshots)`; }
    add('master key outside the data', ok, detail);
  } else add('master key outside the data', false, 'NORDBRISE_MASTER_KEY_FILE not set (master.key lives next to the data and would be in volume snapshots)');
  try { add('central directory private', existsSync(dir) && (statSync(dir).mode & 0o077) === 0, `${dir} ${existsSync(dir) ? (statSync(dir).mode & 0o777).toString(8) : 'missing'}`); } catch (e) { add('central directory private', false, String(e)); }
  const v = schemaVersion(dir);
  add('schema', v === SCHEMA_VERSION || v === 0, `schema ${v}, code ${SCHEMA_VERSION}`);
  const repo = openRepository(dir);
  const owners = users(repo).list((u) => u.role === 'owner' && u.status === 'active');
  add('owner with main and backup key', owners.some((u) => activeCredentials(repo, u.id).length >= 2), `${owners.length} owner(s); keys: ${owners.map((u) => activeCredentials(repo, u.id).length).join(', ') || '–'}`);
  add('not running as root', process.getuid?.() !== 0, `uid ${process.getuid?.() ?? 'n/a'}`);
  add('only device-bound keys', s.manager.requireDeviceBound !== false, s.manager.requireDeviceBound !== false ? 'synced passkeys are refused' : 'manager.requireDeviceBound is off: synced passkeys are accepted');
  if (access?.publicOrigin) {
    // Server mode: project working copies only under the projects root, closed to others; a
    // recent nightly backup (deploy/systemd/nordbrise-backup.timer writes it).
    const pr = access.projectsRoot;
    let prOk = false; let prDetail = 'NORDBRISE_PROJECTS_ROOT not set';
    if (pr) { try { const m = statSync(pr).mode & 0o777; prOk = (m & 0o007) === 0; prDetail = `${pr} ${m.toString(8)}${prOk ? '' : ' (readable or writable by others)'}`; } catch { prDetail = `${pr} missing`; } }
    add('projects root closed to others', prOk, prDetail);
    const bk = path.join(path.dirname(dir), 'backups', 'central-latest.tar.gz');
    let bOk = false; let bDetail = `${bk} missing (backup timer not running?)`;
    try {
      const st = statSync(bk); const ageH = (Date.now() - st.mtimeMs) / 3_600_000;
      bOk = ageH <= 36 && (st.mode & 0o077) === 0;
      bDetail = `${bk}: ${ageH.toFixed(1)} h old, mode ${(st.mode & 0o777).toString(8)}${ageH > 36 ? ' (older than 36 h)' : ''}${(st.mode & 0o077) ? ' (readable by others)' : ''}`;
    } catch { /* missing */ }
    add('recent backup', bOk, bDetail);
  }
  // Hardware keys: new keys only with a Yubico-certified attestation, and every key in use verified.
  // Keys registered before the check existed (or under policy "any") keep working, but are flagged
  // here until they are replaced, so nobody believes "only YubiKeys" before it is true.
  const policy = access?.attestationPolicy ?? s.manager.attestationPolicy ?? 'yubico';
  const allowed = access?.allowedAaguids ?? s.manager.allowedAaguids ?? [];
  add('new keys only as verified YubiKeys', policy === 'yubico', policy === 'yubico'
    ? `attestationPolicy yubico${allowed.length ? `, models: ${allowed.join(', ')}` : ', any YubiKey model'}`
    : `attestationPolicy ${policy}: any authenticator with PIN can be registered, also software and synced passkeys if allowed`);
  const keys = users(repo).list((u) => u.status === 'active').flatMap((u) => activeCredentials(repo, u.id).map((c) => ({ u, c })));
  const unverified = keys.filter(({ c }) => c.capabilities?.attestation !== 'yubico-verified');
  add('every active key is a verified YubiKey', unverified.length === 0, unverified.length
    ? `${unverified.length} of ${keys.length} key(s) without a verified Yubico attestation: ${unverified.map(({ u, c }) => `${u.name}/${c.name}`).join(', ')}; register replacement keys, then revoke these`
    : `${keys.length} key(s), all Yubico-verified`);
  add('billed APIs', true, s.ai.policy.allowBilledApi ? 'ON (every billed action still needs an approval)' : 'off');
  add('cloud agents', true, s.cloud.enabled ? `on, ceiling ${s.cloud.maxBudgetUsdPerTask} USD per task, ${s.cloud.maxMinutes} min` : 'off');
  return { ok: checks.every((c) => c.ok), checks };
}
