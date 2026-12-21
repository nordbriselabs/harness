#!/usr/bin/env node
// @ts-check
/**
 * File-system isolation between the manager and the sandbox runner on the VPS host (run as root).
 *
 * Identities (never shared):
 *   nordbrise-manager   uid/gid 10001   the manager container (compose `user: 10001:10001`)
 *   nordbrise-runner    uid/gid 10002   the sandbox runner (systemd unit)
 *   nordbrise-projects  gid 10003       supplementary group of both; opens RELEASED projects only
 *
 * Layout (owner:group mode):
 *   /etc/nordbrise                 root:10001  0750   runner cannot even enter it
 *   /etc/nordbrise/master.key      root:10001  0440
 *   /etc/nordbrise/runner-projects root:root   0600   the projects released to the runner
 *   /srv/nordbrise/data            10001:10001 0700   records, audit log, encrypted credentials
 *   /srv/nordbrise/projects        10001:10003 0710   runner may pass through, not list it
 *   /srv/nordbrise/projects/<p>    10001:10003 3770   released (sticky: .git cannot be moved)
 *     working files                10002:10003        runner writes, manager reads (group)
 *     .git                         10001:10003 2750   manager's; the runner only reads it
 *   /srv/nordbrise/projects/<p>    10001:10003 0700   not released: manager only
 *   /var/lib/nordbrise-runner      10002:10002 0700   runner state (its key, its token)
 *
 * The permissions alone keep the runner out; the systemd hardening (InaccessiblePaths, ...) is a
 * second layer, not the only one. `verify` checks EFFECTIVE access: it starts a probe process
 * with the runner's real uid, gid and groups (taken from the running service with --runner-pid)
 * and really opens, lists and writes. Nothing is inferred from configuration files.
 *
 *   node deploy/isolation.mjs setup                  (runner stopped; refuses otherwise)
 *   node deploy/isolation.mjs add <project>          (empty private directory to clone into)
 *   node deploy/isolation.mjs release <project>     (stop the runner first; see docs/OPERATIONS.md)
 *   node deploy/isolation.mjs revoke <project>
 *   node deploy/isolation.mjs status
 *   node deploy/isolation.mjs verify [--runner-pid N] [--manager-pid N]
 *   (--root DIR puts the whole layout under DIR; used by the tests)
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, chownSync, closeSync, constants, existsSync, fchmodSync, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { protectedGitPaths } from '../lib/runner/sandbox.mjs';

export const IDS = Object.freeze({ manager: 10001, runner: 10002, projects: 10003 });
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_FILES = 500_000;

/** @param {string} [root] */
export function layout(root = '/') {
  const p = (/** @type {string} */ x) => path.join(root, x);
  return {
    etc: p('etc/nordbrise'), masterKey: p('etc/nordbrise/master.key'), released: p('etc/nordbrise/runner-projects'),
    srv: p('srv/nordbrise'), data: p('srv/nordbrise/data'), projects: p('srv/nordbrise/projects'), runnerState: p('var/lib/nordbrise-runner'),
  };
}

/** @typedef {{ uid: number, gid: number, groups: number[] }} Identity */
/** @param {typeof IDS} ids @returns {{ manager: Identity, runner: Identity }} */
export const identities = (ids = IDS) => ({
  manager: { uid: ids.manager, gid: ids.manager, groups: [ids.projects] },
  runner: { uid: ids.runner, gid: ids.runner, groups: [ids.projects] },
});

/** Real uid/gid/groups of a running process (the service as it actually runs). @param {number} pid */
export function identityFromPid(pid) {
  const s = readFileSync(`/proc/${pid}/status`, 'utf8');
  const field = (/** @type {string} */ k) => (new RegExp(`^${k}:\\s*(.*)$`, 'm').exec(s)?.[1] ?? '').trim().split(/\s+/).filter(Boolean).map(Number);
  const uids = field('Uid'); const gids = field('Gid');
  const cap = /^CapEff:\s*([0-9a-f]+)$/m.exec(s)?.[1] ?? '';
  const nnp = /^NoNewPrivs:\s*(\d)$/m.exec(s)?.[1];
  return { uid: uids[0], gid: gids[0], groups: field('Groups'), allUids: uids, allGids: gids, noCapabilities: /^0+$/.test(cap), noNewPrivs: nnp === '1' };
}

/** @param {string} p @param {number} uid @param {number} gid @param {number} mode */
function ensureDir(p, uid, gid, mode) {
  mkdirSync(p, { recursive: true });
  if (lstatSync(p).isSymbolicLink()) throw new Error(`${p} is a symlink; refused`);
  chownSync(p, uid, gid);
  chmodSync(p, mode);
}

/** @param {ReturnType<typeof layout>} l @returns {string[]} */
export function releasedList(l) {
  if (!existsSync(l.released)) return [];
  return readFileSync(l.released, 'utf8').split('\n').map((s) => s.trim()).filter((s) => NAME.test(s));
}

/** @param {ReturnType<typeof layout>} l @param {string[]} names */
function writeReleased(l, names) {
  const tmp = `${l.released}.tmp`;
  writeFileSync(tmp, [...new Set(names)].sort().map((n) => `${n}\n`).join(''), { mode: 0o600 });
  chownSync(tmp, 0, 0);
  renameSync(tmp, l.released);
}

/** @param {ReturnType<typeof layout>} l @param {string} name */
function projectDir(l, name) {
  if (!NAME.test(name) || name === '.' || name === '..') throw new Error(`invalid project name: ${name}`);
  const d = path.join(l.projects, name);
  const st = lstatSync(d);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${d} is not a plain directory`);
  return d;
}

/** Processes running with the runner's uid (real or effective). @param {number} uid @returns {number[]} */
export function processesOf(uid) {
  /** @type {number[]} */
  const out = [];
  for (const e of readdirSync('/proc')) {
    if (!/^\d+$/.test(e)) continue;
    try {
      if (/^State:\s*[ZX]/m.test(readFileSync(`/proc/${e}/status`, 'utf8'))) continue; // zombie: cannot act
      if (identityFromPid(Number(e)).allUids.includes(uid)) out.push(Number(e));
    } catch { /* gone */ }
  }
  return out;
}

/** @param {typeof IDS} ids @param {{ allowRunnerProcesses?: boolean }} o */
function requireRunnerStopped(ids, o) {
  if (o.allowRunnerProcesses) return;
  const p = processesOf(ids.runner);
  if (p.length) throw new Error(`processes of the runner uid ${ids.runner} are running (${p.map((x) => { try { return `${x} ${readFileSync(`/proc/${x}/cmdline`, 'utf8').replaceAll('\0', ' ').slice(0, 80)}`; } catch { return String(x); } }).join(', ')}); stop nordbrise-sandbox-runner first`);
}

/**
 * Sets owner and mode of a project tree, as root, against a tree the runner may have written.
 * Every node is reached through the descriptor of its parent (/proc/self/fd/N/<name>, opened with
 * O_NOFOLLOW), never through a path the runner could swap: no symlink is ever followed, not in
 * the last and not in an intermediate component. Sockets, fifos and devices are left alone.
 *
 * `mode(kind, rel, ownerBits, uid)` returns [uid, gid, mode] for each node (uid: its current owner).
 * @param {string} dir @param {(kind: 'dir' | 'file', rel: string, own: number, uid: number) => [number, number, number]} mode
 */
function setTree(dir, mode) {
  let n = 0;
  const top = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  /** @param {number} fd @param {string} rel */
  const visit = (fd, rel) => {
    if (++n > 2_000_000) throw new Error('too many files');
    const st = fstatSync(fd);
    const kind = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null;
    if (!kind) return;
    const [uid, gid, m] = mode(kind, rel, st.mode & 0o700, st.uid);
    fchownSync(fd, uid, gid);
    fchmodSync(fd, m);
    if (kind !== 'dir') return;
    for (const name of readdirSync(`/proc/self/fd/${fd}`)) {
      let child;
      try { child = openSync(`/proc/self/fd/${fd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY); } catch { continue; } // symlink (ELOOP), socket, gone
      try { visit(child, rel ? `${rel}/${name}` : name); } finally { closeSync(child); }
    }
  };
  try { visit(top, ''); } finally { closeSync(top); }
}

/**
 * Git metadata of a project, relative to it: `.git` and a gitfile's target inside the project.
 * It stays the manager's and is never writable for the runner: the manager runs git there, and a
 * planted filter driver or hook would run with the manager's rights.
 * @param {string} dir
 */
function gitPaths(dir) {
  return protectedGitPaths(realpathSync(dir)).map((p) => path.relative(realpathSync(dir), p));
}

/** @param {string} rel @param {string[]} git */
const inGit = (rel, git) => git.some((g) => rel === g || rel.startsWith(`${g}/`));

/**
 * Manager-only: the project directory 0700. What the runner wrote stays the runner's: adopting it
 * would turn runner-planted git config (e.g. a submodule's git dir) into the manager's own, which
 * git then trusts. Everything else becomes 10001:10003.
 * @param {string} dir @param {typeof IDS} ids
 */
function makePrivate(dir, ids) {
  chmodSync(dir, 0o700);
  setTree(dir, (kind, rel, own, uid) => {
    if (rel === '') return [ids.manager, ids.projects, 0o700];
    if (uid === ids.runner) return [ids.runner, ids.projects, kind === 'dir' ? 0o2770 : own | (own >> 3)];
    return [ids.manager, ids.projects, kind === 'dir' ? 0o2750 : own | ((own & 0o500) >> 3)];
  });
}

/**
 * Released: the working files belong to the runner (group projects: the manager reads them), the
 * git metadata to the manager (group read-only). The project directory is 3770: setgid keeps new
 * files in the group, sticky stops the runner from renaming or removing `.git`.
 * @param {string} dir @param {typeof IDS} ids
 */
function makeReleased(dir, ids) {
  chmodSync(dir, 0o700);
  const git = gitPaths(dir);
  setTree(dir, (kind, rel, own) => {
    if (rel === '') return [ids.manager, ids.projects, 0o700];
    if (inGit(rel, git)) return [ids.manager, ids.projects, kind === 'dir' ? 0o2750 : own | ((own & 0o500) >> 3)];
    return [ids.runner, ids.projects, kind === 'dir' ? 0o2770 : own | (own >> 3)];
  });
  chmodSync(dir, 0o3770);
}

/** Creates or repairs the layout. Projects keep their released / private state. Runner stopped.
 * @param {{ root?: string, ids?: typeof IDS, allowRunnerProcesses?: boolean }} [o] */
export function setup(o = {}) {
  const ids = o.ids ?? IDS; const l = layout(o.root);
  requireRunnerStopped(ids, o);
  mkdirSync(l.srv, { recursive: true });
  ensureDir(l.etc, 0, ids.manager, 0o750);
  if (existsSync(l.masterKey)) { chownSync(l.masterKey, 0, ids.manager); chmodSync(l.masterKey, 0o440); }
  if (!existsSync(l.released)) writeReleased(l, []);
  ensureDir(l.data, ids.manager, ids.manager, 0o700);
  ensureDir(l.projects, ids.manager, ids.projects, 0o710);
  ensureDir(l.runnerState, ids.runner, ids.runner, 0o700);
  const rel = new Set(releasedList(l));
  for (const e of readdirSync(l.projects)) {
    if (!NAME.test(e)) continue;
    const d = path.join(l.projects, e);
    const st = lstatSync(d);
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if (rel.has(e)) makeReleased(d, ids); else makePrivate(d, ids);
  }
}

/** Creates an empty, private project directory to clone into. @param {string} name @param {{ root?: string, ids?: typeof IDS }} [o] */
export function add(name, o = {}) {
  const ids = o.ids ?? IDS; const l = layout(o.root);
  if (!NAME.test(name)) throw new Error(`invalid project name: ${name}`);
  const d = path.join(l.projects, name);
  mkdirSync(d, { mode: 0o700 });
  chownSync(d, ids.manager, ids.projects);
  chmodSync(d, 0o700);
  return d;
}

/** Opens one project to the runner. Runner stopped. @param {string} name @param {{ root?: string, ids?: typeof IDS, allowRunnerProcesses?: boolean }} [o] */
export function release(name, o = {}) {
  const ids = o.ids ?? IDS; const l = layout(o.root);
  requireRunnerStopped(ids, o);
  makeReleased(projectDir(l, name), ids);
  writeReleased(l, [...releasedList(l), name]);
}

/**
 * Closes one project to the runner (new access). What the runner could read while it was
 * released may have been copied into another released project; revoke cannot undo that.
 * @param {string} name @param {{ root?: string, ids?: typeof IDS }} [o]
 */
export function revoke(name, o = {}) {
  const l = layout(o.root);
  chmodSync(projectDir(l, name), 0o700);
  writeReleased(l, releasedList(l).filter((n) => n !== name));
}

/**
 * Regular files and directories below `dir` (as root sees them). More than MAX_FILES is an error,
 * not a silent partial check.
 * @param {string} dir @returns {{ path: string, dir: boolean, ino: string, nlink: number }[]}
 */
function enumerate(dir) {
  /** @type {{ path: string, dir: boolean, ino: string, nlink: number }[]} */
  const out = [];
  const walk = (/** @type {string} */ p) => {
    if (out.length > MAX_FILES) throw new Error(`more than ${MAX_FILES} entries below ${dir}; not checked partially (raise MAX_FILES)`);
    let st; try { st = lstatSync(p); } catch { return; }
    const e = { path: p, ino: `${st.dev}:${st.ino}`, nlink: st.nlink };
    if (st.isDirectory()) { out.push({ ...e, dir: true }); for (const c of readdirSync(p)) walk(path.join(p, c)); }
    else if (st.isFile()) out.push({ ...e, dir: false });
  };
  walk(dir);
  return out;
}

/**
 * Expected access. `read` opens a file and reads a byte, or lists a directory; `write` creates and
 * removes a file in a directory; `modify` opens a file for writing (changes nothing).
 * @param {{ root?: string }} o
 * @returns {{ who: 'runner' | 'manager', op: 'read' | 'write' | 'modify', path: string, expect: 'allowed' | 'denied', what: string }[]}
 */
export function expectations(o = {}) {
  const l = layout(o.root);
  const rel = new Set(releasedList(l));
  /** @type {ReturnType<typeof expectations>} */
  const x = [];
  const deny = (/** @type {string} */ what, /** @type {string} */ dir) => { for (const e of enumerate(dir)) x.push({ who: 'runner', op: 'read', path: e.path, expect: 'denied', what }); };
  deny('master key / config', l.etc);
  deny('manager data (records, audit, credentials)', l.data);
  x.push({ who: 'runner', op: 'read', path: l.projects, expect: 'denied', what: 'list of projects' });
  x.push({ who: 'runner', op: 'write', path: l.projects, expect: 'denied', what: 'projects root' });
  x.push({ who: 'runner', op: 'write', path: l.srv, expect: 'denied', what: '/srv/nordbrise' });
  for (const e of existsSync(l.projects) ? readdirSync(l.projects) : []) {
    const d = path.join(l.projects, e);
    if (lstatSync(d).isSymbolicLink() || !lstatSync(d).isDirectory()) continue;
    if (rel.has(e)) {
      x.push({ who: 'runner', op: 'read', path: d, expect: 'allowed', what: `released project ${e}` });
      x.push({ who: 'runner', op: 'write', path: d, expect: 'allowed', what: `released project ${e}` });
      for (const g of protectedGitPaths(realpathSync(d))) {
        for (const f of enumerate(g)) x.push({ who: 'runner', op: f.dir ? 'write' : 'modify', path: f.path, expect: 'denied', what: `git metadata of ${e} (the manager runs git there)` });
        x.push({ who: 'runner', op: 'read', path: g, expect: 'allowed', what: `git metadata of ${e} (read-only in the sandbox)` });
      }
    } else {
      deny(`project ${e} (not released)`, d);
      x.push({ who: 'runner', op: 'write', path: d, expect: 'denied', what: `project ${e} (not released)` });
    }
    x.push({ who: 'manager', op: 'read', path: d, expect: 'allowed', what: `project ${e}` });
  }
  x.push({ who: 'runner', op: 'write', path: l.runnerState, expect: 'allowed', what: 'runner state' });
  x.push({ who: 'manager', op: 'read', path: l.runnerState, expect: 'denied', what: 'runner state (its private key)' });
  x.push({ who: 'manager', op: 'read', path: l.masterKey, expect: 'allowed', what: 'master key' });
  x.push({ who: 'manager', op: 'write', path: l.data, expect: 'allowed', what: 'manager data' });
  return x;
}

const PROBE = `
const fs = require('node:fs'); const path = require('node:path');
const ops = JSON.parse(process.argv[1]); const out = [];
for (const o of ops) {
  try {
    if (o.op === 'modify') { fs.closeSync(fs.openSync(o.path, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)); }
    else if (o.op === 'write') { const f = path.join(o.path, '.nordbrise-probe-' + process.pid); fs.writeFileSync(f, 'x', { flag: 'wx' }); fs.unlinkSync(f); }
    else if (fs.statSync(o.path).isDirectory()) fs.readdirSync(o.path);
    else { const fd = fs.openSync(o.path, 'r'); fs.readSync(fd, Buffer.alloc(1)); fs.closeSync(fd); }
    out.push('allowed');
  } catch (e) { out.push(e.code === 'EACCES' || e.code === 'EPERM' ? 'denied' : 'error:' + e.code); }
}
process.stdout.write(JSON.stringify(out));`;

/**
 * Runs the operations as `id` (setpriv: real uid, gid and supplementary groups, no capabilities).
 * @param {Identity} id @param {{ op: string, path: string }[]} ops @returns {string[]}
 */
export function probe(id, ops) {
  if (!ops.length) return [];
  const args = [`--reuid=${id.uid}`, `--regid=${id.gid}`, id.groups.length ? `--groups=${id.groups.join(',')}` : '--clear-groups', '--inh-caps=-all', '--no-new-privs', process.execPath, '-e', PROBE, JSON.stringify(ops.map(({ op, path: p }) => ({ op, path: p })))];
  const r = spawnSync('setpriv', args, { encoding: 'utf8', env: {}, cwd: '/', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`probe as uid ${id.uid} failed: ${r.error?.message ?? r.stderr.trim()}`);
  return JSON.parse(r.stdout);
}

/**
 * Files of an unreleased project that are hard-linked into a released one (the runner linked them
 * while both were released): revoke did not close them.
 * @param {ReturnType<typeof layout>} l @returns {string[]}
 */
function sharedInodes(l) {
  if (!existsSync(l.projects)) return [];
  const rel = new Set(releasedList(l));
  /** @type {Map<string, string>} */
  const closed = new Map();
  /** @type {{ path: string, ino: string }[]} */
  const open = [];
  for (const e of readdirSync(l.projects)) {
    const d = path.join(l.projects, e);
    if (lstatSync(d).isSymbolicLink() || !lstatSync(d).isDirectory()) continue;
    for (const f of enumerate(d)) if (!f.dir && f.nlink > 1) { if (rel.has(e)) open.push(f); else closed.set(f.ino, f.path); }
  }
  return open.filter((f) => closed.has(f.ino)).map((f) => `${f.path} is a hard link of ${closed.get(f.ino)} (project not released)`);
}

/**
 * Checks the identities and the effective access. Returns every failed expectation.
 * @param {{ root?: string, ids?: typeof IDS, runner?: Identity, manager?: Identity, runnerPid?: number }} [o]
 */
export function verify(o = {}) {
  const ids = o.ids ?? IDS; const def = identities(ids);
  const runner = o.runner ?? def.runner; const manager = o.manager ?? def.manager;
  /** @type {string[]} */
  const problems = [];
  if (runner.uid === 0 || runner.gid === 0 || runner.groups.includes(0)) problems.push('runner runs as root or in group root');
  if (runner.uid === manager.uid) problems.push(`runner and manager share uid ${runner.uid}`);
  const mgrGroups = new Set([manager.gid, ...manager.groups]);
  for (const g of [runner.gid, ...runner.groups]) if (g !== ids.projects && mgrGroups.has(g)) problems.push(`runner and manager share group ${g}`);
  if (runner.gid === ids.projects) problems.push('the projects group must not be the runner\'s primary group');
  const docker = /^docker:[^:]*:(\d+):/m.exec(existsSync('/etc/group') ? readFileSync('/etc/group', 'utf8') : '');
  if (docker && [runner.gid, ...runner.groups].includes(Number(docker[1]))) problems.push('runner is in the docker group (that is root on the host)');
  if (o.runnerPid !== undefined) {
    const id = identityFromPid(o.runnerPid);
    if (!id.noCapabilities) problems.push('the runner process has capabilities');
    if (!id.noNewPrivs) problems.push('the runner process does not have NoNewPrivs');
  }
  problems.push(...sharedInodes(layout(o.root)));
  const x = expectations(o);
  for (const who of /** @type {const} */ (['runner', 'manager'])) {
    const mine = x.filter((e) => e.who === who);
    const got = probe(who === 'runner' ? runner : manager, mine);
    mine.forEach((e, i) => { if (got[i] !== e.expect) problems.push(`${who}: ${e.op} ${e.path} (${e.what}) is ${got[i]}, expected ${e.expect}`); });
  }
  return { checked: x.length, problems };
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (/** @type {string} */ n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  if (process.getuid?.() !== 0) throw new Error('run as root');
  const root = opt('root') ?? '/';
  const cmd = argv[0];
  if (cmd === 'setup') { setup({ root }); process.stdout.write('layout ok\n'); return; }
  if (cmd === 'add') { process.stdout.write(`created ${add(String(argv[1]), { root })} (private; clone into it, then: setup)\n`); return; }
  if (cmd === 'release' || cmd === 'revoke') { (cmd === 'release' ? release : revoke)(String(argv[1]), { root }); process.stdout.write(`${cmd}d: ${argv[1]}\n`); return; }
  if (cmd === 'status') { process.stdout.write(`released to the runner: ${releasedList(layout(root)).join(', ') || '(none)'}\n`); return; }
  if (cmd === 'verify') {
    const rp = opt('runner-pid'); const mp = opt('manager-pid');
    const r = verify({ root, ...(rp ? { runner: identityFromPid(Number(rp)), runnerPid: Number(rp) } : {}), ...(mp ? { manager: identityFromPid(Number(mp)) } : {}) });
    if (!rp) process.stdout.write('note: no --runner-pid; probing with the documented ids, not the running service\n');
    for (const p of r.problems) process.stdout.write(`FAIL ${p}\n`);
    process.stdout.write(`${r.checked} checks, ${r.problems.length} failed\n`);
    process.exit(r.problems.length ? 1 : 0);
  }
  throw new Error('usage: isolation.mjs setup | add <p> | release <p> | revoke <p> | status | verify [--runner-pid N] [--manager-pid N]');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((e) => { process.stderr.write(`isolation: ${e instanceof Error ? e.message : e}\n`); process.exit(2); });
}
