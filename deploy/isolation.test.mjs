// @ts-check
// Effective-permission tests: as root, build the real layout in a temp directory, then open,
// list and write files as the actual runner uid/gid/groups (setpriv). Skipped when not root.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IDS, identities, identityFromPid, layout, probe, release, revoke, setup, verify } from './isolation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const asRoot = process.getuid?.() === 0 && spawnSync('setpriv', ['--version']).status === 0;
const skip = asRoot ? false : 'needs root and setpriv (CI runs this file with sudo)';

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

const bwrapOk = asRoot && spawnSync('setpriv', [`--reuid=${IDS.runner}`, `--regid=${IDS.runner}`, '--clear-groups', 'bwrap', '--unshare-all', '--ro-bind', '/', '/', 'true'], { cwd: '/' }).status === 0;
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
    const sandbox = path.join(here, '..', 'lib', 'runner', 'sandbox.mjs');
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
