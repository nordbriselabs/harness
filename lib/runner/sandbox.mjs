// @ts-check
/**
 * Sandboxed command execution with bubblewrap (bwrap), the unprivileged sandbox used by Flatpak.
 * It is an established tool (no own isolation code): this module only builds its argument list.
 *
 * Each command runs with:
 *   - new user, PID, IPC, UTS, cgroup and network namespaces (`--unshare-all`): no network at all,
 *     no view of other processes, a different uid/gid inside;
 *   - a read-only system (/usr, /etc subset) and ONLY the one project directory writable at
 *     /work; nothing else of the host (no other projects, no manager data, no keys, no HOME);
 *   - an empty environment except PATH, HOME=/tmp/home, LANG, CI=1, HARNESS_AUTONOMOUS=1 and
 *     git's safe.directory=/work (the project is owned by the manager's uid, not the runner's);
 *   - a fresh /tmp, `--die-with-parent`, `--new-session` (no terminal injection), a timeout and
 *     an output cap;
 *   - the project's git metadata (`.git`, and a gitfile's target when it lies in the project)
 *     READ-ONLY: code in the sandbox must not plant git config (core.fsmonitor, filters, hooks)
 *     that a later git call outside the sandbox would execute. git status/diff/log still work.
 *
 * If bwrap is missing or user namespaces are blocked, nothing runs (fail closed).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SYSTEM_RO = ['/usr', '/bin', '/lib', '/lib64', '/sbin', '/etc/alternatives', '/etc/ssl', '/etc/ca-certificates', '/etc/localtime', '/etc/passwd', '/etc/group', '/etc/nsswitch.conf'];

/** @param {string} root @param {string} p */
const within = (root, p) => p === root || p.startsWith(`${root}${path.sep}`);

/**
 * Git metadata inside the project that has to be mounted read-only. Refuses a `.git` symlink.
 * @param {string} dir the project's real path
 * @returns {string[]} real paths inside `dir`
 */
export function protectedGitPaths(dir) {
  const dotgit = path.join(dir, '.git');
  let st;
  try { st = lstatSync(dotgit); } catch { return []; }
  if (st.isSymbolicLink()) throw new Error('the project\'s .git is a symlink; refused');
  if (st.isDirectory()) return [dotgit];
  /** @type {string[]} */
  const out = [dotgit];
  const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, 'utf8'));
  if (!m) return out;
  let target;
  try { target = realpathSync(path.resolve(dir, m[1].trim())); } catch { return out; }
  if (within(dir, target)) {
    out.push(target);
    try {
      const common = realpathSync(path.resolve(target, readFileSync(path.join(target, 'commondir'), 'utf8').trim()));
      if (within(dir, common) && !within(target, common)) out.push(common);
    } catch { /* no commondir: not a worktree */ }
  }
  return out.filter((p, i) => !out.some((q, j) => j !== i && q !== p && within(q, p)));
}

/**
 * The bwrap argument list for one command in one project. `toolchains`: extra read-only
 * directories (absolute, e.g. /opt/node22) whose bin/ goes on PATH.
 * @param {{ projectDir: string, command: string, uid?: number, toolchains?: string[] }} o
 */
export function bwrapArgs(o) {
  const dir = realpathSync(o.projectDir);
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv'];
  const extra = (o.toolchains ?? []).filter((t) => path.isAbsolute(t) && !t.includes('..') && existsSync(t)).map((t) => realpathSync(t));
  for (const t of extra) if (t === '/' || ['/home', '/root', '/etc', '/var', '/srv', '/proc', '/sys', '/dev'].some((x) => t === x || t.startsWith(`${x}/`))) throw new Error(`toolchain directory ${t} is not allowed`);
  for (const p of [...SYSTEM_RO, ...extra]) {
    if (!existsSync(p)) continue;
    const real = realpathSync(p);
    // /bin, /lib, ... are symlinks to usr/... on merged-/usr systems: recreate the link.
    if (real !== p && real.startsWith('/usr/')) args.push('--symlink', path.relative('/', real), p);
    else args.push('--ro-bind', p, p);
  }
  args.push(
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/tmp/home',
    '--bind', dir, '/work',
    ...protectedGitPaths(dir).flatMap((p) => ['--ro-bind', p, path.join('/work', path.relative(dir, p))]),
    '--chdir', '/work',
    '--uid', String(o.uid ?? 1000), '--gid', String(o.uid ?? 1000), '--hostname', 'sandbox',
    '--setenv', 'PATH', [...extra.map((t) => `${t}/bin`), '/usr/local/bin', '/usr/bin', '/bin'].join(':'), '--setenv', 'HOME', '/tmp/home', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'CI', '1', '--setenv', 'HARNESS_AUTONOMOUS', '1', '--setenv', 'TMPDIR', '/tmp',
    // The project belongs to the manager (uid 10001), the runner is uid 10002: inside the sandbox
    // the owner shows as nobody, and git would refuse /work as "dubious ownership". Trust /work
    // only (command-line scope; .git is read-only here, so no config can be planted).
    '--setenv', 'GIT_CONFIG_COUNT', '1', '--setenv', 'GIT_CONFIG_KEY_0', 'safe.directory', '--setenv', 'GIT_CONFIG_VALUE_0', '/work',
    '--', '/bin/sh', '-c', o.command,
  );
  return args;
}

/** Does bwrap work here (installed, user namespaces allowed)? @param {string} [bin] */
export function sandboxAvailable(bin = 'bwrap') {
  const r = spawnSync(bin, bwrapArgs({ projectDir: tmpdir(), command: 'true' }), { stdio: 'ignore', timeout: 10_000, env: {} });
  if (r.error) return { ok: false, reason: `bwrap not found (${r.error.message})` };
  if (r.status !== 0) return { ok: false, reason: 'bwrap cannot create namespaces here (user namespaces blocked; see docs/CLOUD_DEPLOYMENT.md)' };
  return { ok: true, reason: 'bwrap works' };
}

/**
 * Runs one command in the sandbox.
 * @param {{ projectDir: string, command: string, timeoutMs?: number, maxOutputBytes?: number, signal?: AbortSignal, bin?: string, uid?: number, toolchains?: string[], onLine?: (l: string) => void }} o
 * @returns {Promise<{ ok: boolean, exitCode: number | null, output: string, error?: string }>}
 */
export function runSandboxed(o) {
  const max = o.maxOutputBytes ?? 200_000;
  const timeout = Math.min(Math.max(o.timeoutMs ?? 300_000, 1000), 600_000);
  return new Promise((resolve) => {
    let args;
    try { args = bwrapArgs(o); } catch (e) { resolve({ ok: false, exitCode: null, output: '', error: `invalid project directory: ${e instanceof Error ? e.message : e}` }); return; }
    const child = spawn(o.bin ?? 'bwrap', args, { stdio: ['ignore', 'pipe', 'pipe'], env: {} });
    let out = '';
    let partial = '';
    const add = (/** @type {Buffer} */ d) => {
      const s = d.toString('utf8');
      if (out.length < max) out += s.slice(0, max - out.length);
      if (o.onLine) { partial += s; const lines = partial.split('\n'); partial = lines.pop() ?? ''; for (const l of lines) o.onLine(l); }
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    let killedBy = '';
    const kill = (/** @type {string} */ why) => { killedBy = why; child.kill('SIGKILL'); };
    const timer = setTimeout(() => kill('timeout'), timeout);
    const onAbort = () => kill('cancelled');
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, exitCode: null, output: out, error: `could not start bwrap: ${e.message}` }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      if (partial && o.onLine) o.onLine(partial);
      resolve({ ok: code === 0 && !killedBy, exitCode: code, output: out, ...(killedBy ? { error: killedBy } : {}) });
    });
  });
}
