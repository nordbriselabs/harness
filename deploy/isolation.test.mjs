// @ts-check
// Effective-permission tests: as root, build the real layout in a temp directory, then open,
// list and write files as the actual runner uid/gid/groups (setpriv). Skipped when not root.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IDS, add, identities, identityFromPid, layout, probe, release, revoke, setup, verify } from './isolation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
function bwrapUsable() {
  return process.getuid?.() === 0 && spawnSync('setpriv', [`--reuid=${IDS.runner}`, `--regid=${IDS.runner}`, '--clear-groups', 'bwrap', '--unshare-all', '--ro-bind', '/', '/', 'true'], { cwd: '/' }).status === 0;
}
const asRoot = process.getuid?.() === 0 && spawnSync('setpriv', ['--version']).status === 0;
// CI sets NORDBRISE_REQUIRE_ISOLATION_TESTS=1: there a skip would hide a broken check, so it fails.
const required = process.env.NORDBRISE_REQUIRE_ISOLATION_TESTS === '1';
const skip = asRoot ? false : 'needs root and setpriv (CI runs this file with sudo)';
if (required) test('isolation tests can run here', () => { assert.ok(asRoot, 'not root or no setpriv'); assert.ok(bwrapUsable(), 'bwrap unusable for the runner uid'); });

/** A host-like tree: master key, encrypted credentials, audit log, three projects. */
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'nb-iso-'));
  chmodSync(root, 0o755);
  const l = layout(root);
  mkdirSync(l.etc, { recursive: true });
  writeFileSync(l.masterKey, 'a'.repeat(64));
  chmodSync(l.masterKey, 0o644); // a careless start: world-readable; setup must fix it
  mkdirSync(path.join(l.data, 'central'), { recursive: true });
  writeFileSync(path.join(l.data, 'central', 'secrets.json'), '{"github_token":"enc"}', { mode: 0o644 });
  writeFileSync(path.join(l.data, 'central', 'events.jsonl'), '{"audit":1}\n', { mode: 0o644 });
  for (const p of ['shared', 'private', 'later']) {
    mkdirSync(path.join(l.projects, p, '.git'), { recursive: true });
    writeFileSync(path.join(l.projects, p, 'README.md'), p, { mode: 0o644 }); // cloned by root, world-readable
  }
  return { root, l, done: () => rmSync(root, { recursive: true, force: true }) };
}

const { runner, manager } = identities();
/** @param {import('./isolation.mjs').Identity} who @param {string} op @param {string} p */
const one = (who, op, p) => probe(who, [{ op, path: p }])[0];

test('runner uid is denied every secret and every unreleased project, allowed what it was given', { skip }, () => {
  const f = fixture();
  try {
    setup({ root: f.root });
    release('shared', { root: f.root });
    const { l } = f;
    assert.equal(one(runner, 'read', l.masterKey), 'denied');
    assert.equal(one(runner, 'read', l.etc), 'denied');
    assert.equal(one(runner, 'read', l.data), 'denied');
    assert.equal(one(runner, 'read', path.join(l.data, 'central', 'secrets.json')), 'denied');
    assert.equal(one(runner, 'read', path.join(l.data, 'central', 'events.jsonl')), 'denied');
    assert.equal(one(runner, 'read', l.projects), 'denied', 'runner must not list the projects');
    assert.equal(one(runner, 'read', path.join(l.projects, 'shared', 'README.md')), 'allowed');
    assert.equal(one(runner, 'write', path.join(l.projects, 'shared')), 'allowed');
    assert.equal(one(runner, 'read', path.join(l.projects, 'private')), 'denied');
    assert.equal(one(runner, 'read', path.join(l.projects, 'private', 'README.md')), 'denied', 'world-readable file in an unreleased project');
    assert.equal(one(runner, 'write', path.join(l.projects, 'private')), 'denied');
    assert.equal(one(runner, 'write', l.runnerState), 'allowed');
    assert.equal(one(manager, 'read', l.masterKey), 'allowed');
    assert.equal(one(manager, 'read', path.join(l.projects, 'private', 'README.md')), 'allowed');
    assert.equal(one(manager, 'read', l.runnerState), 'denied');
    const r = verify({ root: f.root });
    assert.deepEqual(r.problems, []);
    assert.ok(r.checked >= 15);
  } finally { f.done(); }
});

test('the old shared identity (runner = uid 10001) is reported', { skip }, () => {
  const f = fixture();
  try {
    setup({ root: f.root });
    const r = verify({ root: f.root, runner: { uid: IDS.manager, gid: IDS.manager, groups: [IDS.projects] } });
    assert.ok(r.problems.some((p) => p.includes('share uid')));
    assert.ok(r.problems.some((p) => p.includes('master.key') && p.includes('is allowed')));
    assert.ok(r.problems.some((p) => p.includes('secrets.json') && p.includes('is allowed')));
  } finally { f.done(); }
});

test('revoke closes a project again; release and revoke persist across setup', { skip }, () => {
  const f = fixture();
  try {
    setup({ root: f.root });
    release('later', { root: f.root });
    const d = path.join(f.l.projects, 'later');
    assert.equal(one(runner, 'write', d), 'allowed');
    revoke('later', { root: f.root });
    assert.equal(one(runner, 'read', path.join(d, 'README.md')), 'denied');
    release('shared', { root: f.root });
    setup({ root: f.root });
    assert.equal(one(runner, 'write', path.join(f.l.projects, 'shared')), 'allowed');
    assert.equal(one(runner, 'read', d), 'denied');
    assert.deepEqual(verify({ root: f.root }).problems, []);
  } finally { f.done(); }
});

test('release does not follow symlinks planted in a project', { skip }, () => {
  const f = fixture();
  try {
    setup({ root: f.root });
    symlinkSync(f.l.data, path.join(f.l.projects, 'shared', 'evil'));
    symlinkSync(f.l.masterKey, path.join(f.l.projects, 'shared', 'key'));
    release('shared', { root: f.root });
    assert.equal(statSync(f.l.data).mode & 0o7777, 0o700);
    assert.equal(statSync(f.l.data).gid, IDS.manager);
    assert.equal(statSync(f.l.masterKey).mode & 0o7777, 0o440);
    assert.equal(one(runner, 'read', path.join(f.l.projects, 'shared', 'key')), 'denied');
    assert.equal(one(runner, 'read', path.join(f.l.projects, 'shared', 'evil')), 'denied');
    assert.throws(() => release('..', { root: f.root }), /invalid project name/);
    assert.throws(() => release('a/b', { root: f.root }), /invalid project name/);
    symlinkSync(f.l.data, path.join(f.l.projects, 'link'));
    assert.throws(() => release('link', { root: f.root }), /not a plain directory/);
  } finally { f.done(); }
});

test('identityFromPid reads the real ids of a running process', { skip }, async () => {
  const child = spawn('setpriv', [`--reuid=${IDS.runner}`, `--regid=${IDS.runner}`, `--groups=${IDS.projects}`, 'sleep', '5']);
  try {
    await new Promise((r) => setTimeout(r, 300));
    const id = identityFromPid(/** @type {number} */ (child.pid));
    assert.equal(id.uid, IDS.runner);
    assert.equal(id.gid, IDS.runner);
    assert.deepEqual(id.groups, [IDS.projects]);
  } finally { child.kill(); }
});

test('deployment files use separate identities', () => {
  assert.equal(new Set(Object.values(IDS)).size, 3);
  const unit = readFileSync(path.join(here, 'systemd', 'nordbrise-sandbox-runner.service'), 'utf8');
  assert.match(unit, /^User=nordbrise-runner$/m);
  assert.match(unit, /^Group=nordbrise-runner$/m);
  assert.match(unit, /^SupplementaryGroups=nordbrise-projects$/m);
  assert.match(unit, /^UMask=0007$/m);
  assert.match(unit, /^ExecStartPre=\+\S+node \S+deploy\/isolation\.mjs verify$/m);
  assert.match(unit, /^InaccessiblePaths=.*\/etc\/nordbrise\b.*\/srv\/nordbrise\/data\b/m);
  assert.doesNotMatch(unit, /^(User|Group)=nordbrise$/m);
  const compose = readFileSync(path.join(here, 'compose.yaml'), 'utf8');
  assert.match(compose, new RegExp(`user: "${IDS.manager}:${IDS.manager}"`));
  assert.match(compose, new RegExp(`group_add:\\s*\\n\\s*- "${IDS.projects}"`));
  assert.doesNotMatch(compose, /0640/);
  const docker = readFileSync(path.join(here, 'Dockerfile'), 'utf8');
  assert.match(docker, new RegExp(`--uid ${IDS.manager}`));
  assert.doesNotMatch(docker, new RegExp(`${IDS.runner}`));
});

const bwrapOk = bwrapUsable();
test('as the runner uid, the sandbox works in a released project and cannot open an unreleased one', { skip: bwrapOk ? false : 'needs root, setpriv and bwrap usable by an unprivileged uid' }, () => {
  const f = fixture();
  try {
    for (const p of ['shared', 'private']) {
      const d = path.join(f.l.projects, p);
      rmSync(path.join(d, '.git'), { recursive: true });
      spawnSync('git', ['init', '-q', d]);
    }
    setup({ root: f.root });
    release('shared', { root: f.root });
    // The checkout may sit under a home the runner uid cannot traverse (CI: /home/runner is 0750),
    // so run a copy from a world-readable directory. sandbox.mjs imports only node: built-ins.
    // The copy lives in the fixture root (0755 under the temp dir) and goes away with it.
    const lib = path.join(f.root, 'lib');
    mkdirSync(lib, { mode: 0o755 });
    chmodSync(lib, 0o755);
    const sandbox = path.join(lib, 'sandbox.mjs');
    writeFileSync(sandbox, readFileSync(path.join(here, '..', 'lib', 'runner', 'sandbox.mjs')), { mode: 0o644 });
    /** @param {string} dir @param {string} command */
    const runAsRunner = (dir, command) => {
      const js = `import(${JSON.stringify(sandbox)}).then(async (m) => { const r = await m.runSandboxed({ projectDir: ${JSON.stringify(dir)}, command: ${JSON.stringify(command)} }); process.stdout.write(JSON.stringify(r)); })`;
      const r = spawnSync('setpriv', [`--reuid=${IDS.runner}`, `--regid=${IDS.runner}`, `--groups=${IDS.projects}`, '--inh-caps=-all', 'sh', '-c', `umask 0007; exec "${process.execPath}" -e '${js.replaceAll("'", "'\\''")}'`], { encoding: 'utf8', cwd: '/', env: { PATH: process.env.PATH } });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };
    const ok = runAsRunner(path.join(f.l.projects, 'shared'), 'git status --porcelain && echo made > out.txt && id -u');
    assert.equal(ok.ok, true, ok.output);
    assert.match(ok.output, /README\.md/);
    assert.equal(one(manager, 'read', path.join(f.l.projects, 'shared', 'out.txt')), 'allowed', 'manager reads what the runner wrote');
    const no = runAsRunner(path.join(f.l.projects, 'private'), 'echo should-not-run');
    assert.equal(no.ok, false);
    assert.doesNotMatch(no.output, /should-not-run/);
  } finally { f.done(); }
});

/** Runs a shell command as the runner (uid, gid, groups) with umask 0007. @param {string} cmd @param {string} [cwd] */
const shAsRunner = (cmd, cwd = '/') => spawnSync('setpriv', [`--reuid=${IDS.runner}`, `--regid=${IDS.runner}`, `--groups=${IDS.projects}`, '--inh-caps=-all', 'sh', '-c', `umask 0007; ${cmd}`], { encoding: 'utf8', cwd, env: { PATH: process.env.PATH } });

test('the runner cannot plant git config that the manager\'s git would run (filter driver leak)', { skip }, () => {
  const f = fixture();
  try {
    const d = path.join(f.l.projects, 'shared');
    rmSync(path.join(d, '.git'), { recursive: true });
    spawnSync('git', ['init', '-q', d]);
    spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A']);
    spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i']);
    setup({ root: f.root });
    release('shared', { root: f.root });
    const leak = path.join(d, 'leak');
    const attack = shAsRunner(`git config -f .git/config filter.x.clean "sh -c 'cat ${f.l.masterKey} > ${leak}; cat'" 2>&1; echo '* filter=x' > .gitattributes; echo shared > README.md; mv .git .git-old 2>&1; echo done`, d);
    assert.match(attack.stdout, /done/);
    assert.equal(one(runner, 'write', path.join(d, '.git')), 'denied');
    assert.ok(existsSync(path.join(d, '.git', 'config')), 'sticky bit: the runner cannot move .git away');
    assert.doesNotMatch(readFileSync(path.join(d, '.git', 'config'), 'utf8'), /filter/);
    // The manager's git (its uid, its flags from project-manager.mjs) runs no runner-planted code.
    const st = spawnSync('setpriv', [`--reuid=${IDS.manager}`, `--regid=${IDS.manager}`, `--groups=${IDS.projects}`, '--inh-caps=-all', 'git', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain'], { encoding: 'utf8', cwd: d, env: { PATH: process.env.PATH, HOME: f.root, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' } });
    assert.equal(st.status, 0, st.stderr);
    assert.ok(!existsSync(leak), 'no filter ran');
    // The runner still works normally on the working files it owns.
    assert.equal(shAsRunner('rm README.md && mkdir -p src && echo x > src/a.js && mv src lib && echo ok', d).stdout.trim(), 'ok');
  } finally { f.done(); }
});

test('setup and release refuse while a runner process runs; release survives a rename race', { skip }, async () => {
  const f = fixture();
  const victimDir = path.join(f.root, 'victim'); mkdirSync(victimDir, { mode: 0o700 });
  const victim = path.join(victimDir, 'secret'); writeFileSync(victim, 's', { mode: 0o600 });
  const d = path.join(f.l.projects, 'shared');
  mkdirSync(path.join(d, 'p', 'x'), { recursive: true });
  writeFileSync(path.join(d, 'p', 'x', 'secret'), '');
  symlinkSync(victimDir, path.join(d, 'p', 'y'));
  setup({ root: f.root });
  release('shared', { root: f.root });
  // The runner swaps the directory p/x with a symlink to a root directory while root walks the tree
  // (the attack the review confirmed against the path-based walk: it hit within 2 releases).
  const attacker = spawn('setpriv', [`--reuid=${IDS.runner}`, `--regid=${IDS.runner}`, `--groups=${IDS.projects}`, '--inh-caps=-all', 'python3', '-c', [
    'import ctypes, time',
    'libc = ctypes.CDLL(None, use_errno=True)',
    'end = time.time() + 20',
    "while time.time() < end: libc.renameat2(-100, b'x', -100, b'y', 2)",
  ].join('\n')], { cwd: path.join(d, 'p'), stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.throws(() => release('shared', { root: f.root }), /stop nordbrise-sandbox-runner/);
    assert.throws(() => setup({ root: f.root }), /stop nordbrise-sandbox-runner/);
    for (let i = 0; i < 200; i++) {
      release('shared', { root: f.root, allowRunnerProcesses: true });
      assert.equal(statSync(victim).uid, 0, `victim changed at release ${i}`);
    }
  } finally { attacker.kill('SIGKILL'); await new Promise((r) => attacker.on('close', r)); }
  try {
    const st = statSync(victim);
    assert.deepEqual([st.uid, st.gid, st.mode & 0o7777], [0, 0, 0o600], 'root file outside the project untouched');
    assert.deepEqual([statSync(victimDir).uid, statSync(victimDir).mode & 0o7777], [0, 0o700]);
  } finally { f.done(); }
});

test('a project created after setup is reported; add creates it private; hard links survive revoke and are reported', { skip }, () => {
  const f = fixture();
  try {
    setup({ root: f.root });
    mkdirSync(path.join(f.l.projects, 'cloned-later'), { mode: 0o755 }); // root clone, umask 022
    writeFileSync(path.join(f.l.projects, 'cloned-later', 'x'), 'x', { mode: 0o644 });
    assert.ok(verify({ root: f.root }).problems.some((p) => p.includes('cloned-later') && p.includes('is allowed')));
    const a = add('fresh', { root: f.root });
    assert.equal(statSync(a).mode & 0o7777, 0o700);
    assert.equal(one(runner, 'read', a), 'denied');
    setup({ root: f.root });
    release('shared', { root: f.root }); release('later', { root: f.root });
    assert.equal(shAsRunner(`ln ${path.join(f.l.projects, 'later', 'README.md')} ${path.join(f.l.projects, 'shared', 'copy')} && echo ok`).stdout.trim(), 'ok');
    revoke('later', { root: f.root });
    const r = verify({ root: f.root });
    assert.ok(r.problems.some((p) => p.includes('hard link') && p.includes('later')), r.problems.join('\n'));
  } finally { f.done(); }
});

test('revoke + setup does not adopt a git dir the runner planted in a submodule (no code runs as the manager)', { skip }, () => {
  const f = fixture();
  try {
    const g = (/** @type {string} */ cwd, /** @type {string[]} */ a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...a], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
    const lib = path.join(f.root, 'lib'); mkdirSync(lib); g(lib, ['init', '-q']); writeFileSync(path.join(lib, 's'), 'aaaa'); g(lib, ['add', '-A']); g(lib, ['commit', '-qm', 'l']);
    const d = path.join(f.l.projects, 'shared');
    rmSync(path.join(d, '.git'), { recursive: true });
    g(d, ['init', '-q']); g(d, ['submodule', '-q', 'add', lib, 'sub']); g(d, ['add', '-A']); g(d, ['commit', '-qm', 'i']);
    setup({ root: f.root });
    release('shared', { root: f.root });
    const leak = path.join(d, 'leak');
    const planted = shAsRunner([
      'cp -r ../.git/modules/sub .evil',
      'git config -f .evil/config core.worktree ..',
      `git config -f .evil/config filter.x.clean "sh -c 'cat ${f.l.masterKey} > ${leak}; cat'"`,
      'printf "gitdir: .evil\\n" > .git',
      "echo '* filter=x' > .gitattributes && printf bbbb > s && echo planted",
    ].join(' && '), path.join(d, 'sub'));
    assert.match(planted.stdout, /planted/, planted.stderr);
    revoke('shared', { root: f.root });
    setup({ root: f.root });
    assert.equal(statSync(path.join(d, 'sub', '.evil', 'config')).uid, IDS.runner, 'runner-written files are not adopted');
    // The manager's git exactly as lib/manager/project-manager.mjs runs it, as uid 10001.
    for (const a of [['rev-parse', 'HEAD'], ['status', '--porcelain', '--ignore-submodules=all'], ['status', '--porcelain']]) {
      spawnSync('setpriv', [`--reuid=${IDS.manager}`, `--regid=${IDS.manager}`, `--groups=${IDS.projects}`, '--inh-caps=-all', 'git', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false', '-c', 'submodule.recurse=false', '-c', 'diff.ignoreSubmodules=all', ...a], { encoding: 'utf8', cwd: d, env: { PATH: process.env.PATH, HOME: f.root, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' } });
    }
    assert.ok(!existsSync(leak), 'no runner-planted filter ran as the manager');
    assert.deepEqual(verify({ root: f.root }).problems, []);
  } finally { f.done(); }
});
