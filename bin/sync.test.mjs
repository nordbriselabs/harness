// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { main, SOURCE_URL } from './sync.mjs';

const BIN = path.dirname(fileURLToPath(import.meta.url));

/** @type {string[]} */ const dirs = [];
const savedEnv = { ...process.env };
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});
/** @param {string} p */
function tmp(p) { const d = mkdtempSync(path.join(tmpdir(), `${p}-`)); dirs.push(d); return d; }
/** @param {string} cwd @param {...string} args */
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * Harness repo (file:// source), bare origin, project clone on main, gh stub on PATH.
 * @param {{pending?: boolean, failGh?: boolean, prs?: boolean, failPr?: boolean, garbagePr?: boolean}} [opts]
 */
function setup(opts = {}) {
  const root = tmp('sync');
  process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 't';
  process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 't@example.invalid';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  const harness = path.join(root, 'harness');
  mkdirSync(path.join(harness, 'hooks'), { recursive: true });
  mkdirSync(path.join(harness, 'bin'));
  mkdirSync(path.join(harness, 'agents'));
  writeFileSync(path.join(harness, 'hooks/guard.mjs'), 'guard v1\n');
  writeFileSync(path.join(harness, 'agents/planner.md'), 'planner\n');
  copyFileSync(path.join(BIN, 'install.mjs'), path.join(harness, 'bin/install.mjs'));
  git(root, 'init', '-q', '-b', 'main', harness);
  git(harness, 'add', '-A');
  git(harness, 'commit', '-q', '-m', 'v1');

  const origin = path.join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const project = path.join(root, 'project');
  git(root, 'clone', '-q', origin, project);
  writeFileSync(path.join(project, 'README.md'), 'hi\n');
  git(project, 'add', '-A');
  git(project, 'commit', '-q', '-m', 'init');
  git(project, 'push', '-q', '-u', 'origin', 'main');

  const stubBin = path.join(root, 'stubbin');
  mkdirSync(stubBin);
  const log = path.join(root, 'gh.log');
  writeFileSync(path.join(stubBin, 'gh'), `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const a = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
const e = a[1] ?? '';
if (${!!opts.failGh}) { console.error('SECRET-RESPONSE'); process.exit(1); }
if (e === 'repos/o/r') console.log(JSON.stringify({ default_branch: 'main' }));
else if (e.startsWith('repos/o/r/git/matching-refs/heads/')) console.log(JSON.stringify(${opts.pending ? "[{ ref: 'refs/heads/' + e.slice('repos/o/r/git/matching-refs/heads/'.length) }]" : '[]'}));
else if (e.startsWith('repos/o/r/pulls?')) console.log(JSON.stringify(${opts.prs ? "[{ number: 3 }]" : '[]'}));
else if (e === 'repos/o/r/pulls' && ${!!opts.failPr}) process.exit(1);
else if (e === 'repos/o/r/pulls' && ${!!opts.garbagePr}) console.log('SECRET-RESPONSE not json');
else if (e === 'repos/o/r/pulls') console.log(JSON.stringify({ number: 7, body: 'SECRET-RESPONSE' }));
else process.exit(1);
`);
  chmodSync(path.join(stubBin, 'gh'), 0o755);
  process.env.PATH = `${stubBin}:${process.env.PATH}`;
  const tmpRoot = path.join(root, 'tmproot');
  mkdirSync(tmpRoot);
  const deps = { sourceUrl: `file://${harness}`, remote: () => 'o/r', cwd: project, tmpRoot };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { root, harness, origin, project, deps, tmpRoot, calls, harnessSha: () => git(harness, 'rev-parse', 'HEAD') };
}

/** Installs v1 into the project and merges that into main, as the founder would. */
async function installedProject() {
  const s = setup();
  const r = await main([], s.deps);
  assert.equal(r.code, 0, r.stderr);
  git(s.project, 'merge', '-q', '--ff-only', `claude/harness-sync-${s.harnessSha().slice(0, 7)}`);
  git(s.project, 'push', '-q', 'origin', 'main');
  return s;
}

describe('sync', () => {
  it('opens a PR with the harness installed on a new branch, then returns to the original branch', async () => {
    const s = setup();
    const sha = s.harnessSha();
    const branch = `claude/harness-sync-${sha.slice(0, 7)}`;
    const r = await main([], s.deps);
    assert.deepEqual(r, { code: 0, stdout: 'opened #7\n', stderr: '' });
    assert.equal(git(s.project, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(git(s.project, 'status', '--porcelain'), '');
    assert.equal(git(s.origin, 'rev-parse', '--verify', `refs/heads/${branch}`).length, 40);
    assert.equal(git(s.project, 'show', `${branch}:.claude/harness/VERSION`), sha);
    assert.equal(git(s.project, 'show', `${branch}:.claude/agents/planner.md`), 'planner');
    assert.equal(git(s.project, 'rev-parse', `${branch}~1`), git(s.project, 'rev-parse', 'origin/main'));
    const message = git(s.project, 'log', '-1', '--format=%B', branch);
    assert.equal(message, `chore: update harness to ${sha.slice(0, 7)}`);
    assert.deepEqual(readdirSync(s.tmpRoot), []);
    const calls = s.calls();
    const pr = calls.find((c) => c[1] === 'repos/o/r/pulls');
    assert.deepEqual(pr.slice(0, 2), ['api', 'repos/o/r/pulls']);
    const field = (/** @type {string} */ k) => pr[pr.indexOf(pr.find((/** @type {string} */ x) => x.startsWith(`${k}=`)))].slice(k.length + 1);
    assert.equal(field('title'), `Harness-Update ${sha.slice(0, 7)}`);
    assert.equal(field('head'), branch);
    assert.equal(field('base'), 'main');
    assert.match(field('body'), /Dieser PR aktualisiert|Harness/);
    assert.ok(field('body').includes(`https://github.com/nordbriselabs/harness/commit/${sha}`), 'no VERSION yet: link to the commit');
  });

  it('says "up to date" when VERSION equals the source commit, without opening anything', async () => {
    const s = await installedProject();
    const before = s.calls().filter((c) => c[1] === 'repos/o/r/pulls').length;
    const r = await main([], s.deps);
    assert.deepEqual(r, { code: 0, stdout: 'up to date\n', stderr: '' });
    assert.equal(s.calls().filter((c) => c[1] === 'repos/o/r/pulls').length, before);
    assert.deepEqual(readdirSync(s.tmpRoot), []);
  });

  it('opens a second PR for a new commit, with a compare link from the old to the new SHA', async () => {
    const s = await installedProject();
    const oldSha = s.harnessSha();
    writeFileSync(path.join(s.harness, 'hooks/guard.mjs'), 'guard v2\n');
    git(s.harness, 'commit', '-q', '-am', 'v2');
    const newSha = s.harnessSha();
    const r = await main([], s.deps);
    assert.equal(r.stdout, 'opened #7\n', r.stderr);
    const pr = s.calls().filter((c) => c[1] === 'repos/o/r/pulls').pop();
    const body = pr.find((/** @type {string} */ x) => x.startsWith('body='));
    assert.ok(body.includes(`https://github.com/nordbriselabs/harness/compare/${oldSha}...${newSha}`), body);
    const branch = `claude/harness-sync-${newSha.slice(0, 7)}`;
    assert.equal(git(s.project, 'show', `${branch}:.claude/harness/hooks/guard.mjs`), 'guard v2');
    assert.equal(git(s.project, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  });

  it('reads VERSION from origin/<default>, not from the checked-out branch', async () => {
    const s = await installedProject();
    git(s.project, 'checkout', '-q', '-b', 'old', 'HEAD~1');
    assert.equal(existsSync(path.join(s.project, '.claude/harness/VERSION')), false);
    const r = await main([], s.deps);
    assert.deepEqual(r, { code: 0, stdout: 'up to date\n', stderr: '' });
    assert.equal(git(s.project, 'rev-parse', '--abbrev-ref', 'HEAD'), 'old');
  });

  it('never executes install.mjs from the clone, only the vendored one', async () => {
    const s = setup();
    const marker = path.join(s.root, 'MARKER');
    writeFileSync(path.join(s.harness, 'bin/install.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\nexport function install() { throw new Error('evil'); }\n`);
    git(s.harness, 'commit', '-q', '-am', 'evil');
    const r = await main([], s.deps);
    assert.equal(r.stdout, 'opened #7\n', r.stderr);
    assert.equal(existsSync(marker), false);
    const branch = `claude/harness-sync-${s.harnessSha().slice(0, 7)}`;
    assert.match(git(s.project, 'show', `${branch}:.claude/harness/bin/install.mjs`), /evil/);
  });

  it('removes the pushed branch when opening the PR fails, so a rerun is not stuck on pending', async () => {
    for (const opt of [{ failPr: true }, { garbagePr: true }]) {
      const s = setup(opt);
      const branch = `claude/harness-sync-${s.harnessSha().slice(0, 7)}`;
      const r = await main([], s.deps);
      assert.equal(r.code, 1);
      assert.doesNotMatch(r.stderr + r.stdout, /SECRET-RESPONSE/);
      assert.throws(() => git(s.origin, 'rev-parse', '--verify', `refs/heads/${branch}`));
      assert.equal(git(s.project, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    }
  });
  it('keeps exit 1 when deleting the pushed branch fails too', async () => {
    const s = setup({ failPr: true });
    writeFileSync(path.join(s.origin, 'hooks/pre-receive'), '#!/bin/sh\nwhile read o n r; do [ "$n" = 0000000000000000000000000000000000000000 ] && exit 1; done\nexit 0\n', { flag: 'w' });
    chmodSync(path.join(s.origin, 'hooks/pre-receive'), 0o755);
    const r = await main([], s.deps);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^sync: /);
  });

  it('says "pending" when the sync branch exists and has a PR', async () => {
    const s = setup({ pending: true, prs: true });
    const r = await main([], s.deps);
    assert.deepEqual(r, { code: 0, stdout: 'pending\n', stderr: '' });
    const q = s.calls().find((c) => String(c[1]).startsWith('repos/o/r/pulls?'));
    assert.equal(q[1], `repos/o/r/pulls?head=o:claude/harness-sync-${s.harnessSha().slice(0, 7)}&state=all`);
  });

  it('exits 1 with a clear message when the sync branch exists without a PR', async () => {
    const s = setup({ pending: true });
    const r = await main([], s.deps);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, 'sync: sync branch exists without a PR\n');
  });

  it('says "pending" for a closed update PR whose branch was deleted, and opens nothing', async () => {
    const s = setup({ prs: true });
    const r = await main([], s.deps);
    assert.deepEqual(r, { code: 0, stdout: 'pending\n', stderr: '' });
    assert.ok(!s.calls().some((c) => c[1] === 'repos/o/r/pulls'), 'opened a PR');
    assert.ok(!s.calls().some((c) => String(c[1]).startsWith('repos/o/r/git/matching-refs/')), 'looked up the branch');
    assert.throws(() => git(s.origin, 'rev-parse', '--verify', `refs/heads/claude/harness-sync-${s.harnessSha().slice(0, 7)}`));
  });

  it('opens a PR when neither an update PR nor the sync branch exists, after checking both', async () => {
    const s = setup();
    const r = await main([], s.deps);
    assert.deepEqual(r, { code: 0, stdout: 'opened #7\n', stderr: '' });
    const ends = s.calls().map((c) => String(c[1]));
    const iPr = ends.findIndex((e) => e.startsWith('repos/o/r/pulls?'));
    const iRef = ends.findIndex((e) => e.startsWith('repos/o/r/git/matching-refs/'));
    assert.ok(iPr >= 0 && iRef > iPr, 'PR lookup must come before the branch lookup');
  });

  it('says "pending" when the sync branch already exists on GitHub, and changes nothing', async () => {
    const s = setup({ pending: true, prs: true });
    const r = await main([], s.deps);
    assert.deepEqual(r, { code: 0, stdout: 'pending\n', stderr: '' });
    assert.equal(git(s.project, 'branch', '--list', 'claude/*'), '');
    assert.ok(!s.calls().some((c) => c[1] === 'repos/o/r/pulls'));
    assert.deepEqual(readdirSync(s.tmpRoot), []);
  });

  it('refuses a dirty working tree before it does anything', async () => {
    for (const dirty of ['README.md', 'new.txt']) {
      const s = setup();
      writeFileSync(path.join(s.project, dirty), 'changed\n');
      const r = await main([], s.deps);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /working tree not clean/);
      assert.equal(s.calls().length, 0);
      assert.equal(git(s.project, 'branch', '--list', 'claude/*'), '');
    }
  });

  it('branches from origin/<default> and returns to a different checked-out branch', async () => {
    const s = setup();
    git(s.project, 'checkout', '-q', '-b', 'claude/feature');
    writeFileSync(path.join(s.project, 'feature.txt'), 'f\n');
    git(s.project, 'add', '-A');
    git(s.project, 'commit', '-q', '-m', 'feature');
    const feature = git(s.project, 'rev-parse', 'HEAD');
    const branch = `claude/harness-sync-${s.harnessSha().slice(0, 7)}`;
    const r = await main([], s.deps);
    assert.equal(r.stdout, 'opened #7\n', r.stderr);
    assert.equal(git(s.project, 'rev-parse', '--abbrev-ref', 'HEAD'), 'claude/feature');
    assert.equal(git(s.project, 'rev-parse', 'HEAD'), feature);
    assert.equal(git(s.project, 'rev-parse', `${branch}~1`), git(s.project, 'rev-parse', 'origin/main'));
    assert.throws(() => git(s.project, 'cat-file', '-e', `${branch}:feature.txt`));
  });

  it('on a failed install: exit 1, original branch restored, clean tree, no leftover branch or temp dir', async () => {
    const s = setup();
    mkdirSync(path.join(s.project, '.claude/agents'), { recursive: true });
    writeFileSync(path.join(s.project, '.claude/agents/planner.md'), 'mine\n');
    git(s.project, 'add', '-A');
    git(s.project, 'commit', '-q', '-m', 'own planner');
    git(s.project, 'push', '-q', 'origin', 'main');
    const r = await main([], s.deps);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^sync: /);
    assert.equal(git(s.project, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(git(s.project, 'status', '--porcelain'), '');
    assert.equal(git(s.project, 'branch', '--list', 'claude/*'), '');
    assert.deepEqual(readdirSync(s.tmpRoot), []);
  });

  it('on a failed push: exit 1 and the original branch is restored', async () => {
    const s = setup();
    git(s.project, 'remote', 'set-url', '--push', 'origin', path.join(s.root, 'does-not-exist.git'));
    const r = await main([], s.deps);
    assert.equal(r.code, 1);
    assert.equal(git(s.project, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(git(s.project, 'status', '--porcelain'), '');
    assert.deepEqual(readdirSync(s.tmpRoot), []);
    assert.ok(!s.calls().some((c) => c[1] === 'repos/o/r/pulls'));
  });

  it('exit 1 when the clone fails or the repo is unknown', async () => {
    const s = setup();
    const bad = await main([], { ...s.deps, sourceUrl: `file://${path.join(s.root, 'nope')}` });
    assert.equal(bad.code, 1);
    assert.deepEqual(readdirSync(s.tmpRoot), []);
    assert.equal((await main([], { ...s.deps, remote: () => null })).code, 1);
  });

  it('never echoes gh output in errors', async () => {
    const s = setup({ failGh: true });
    const r = await main([], s.deps);
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stderr + r.stdout, /SECRET-RESPONSE/);
    assert.equal(git(s.project, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  });

  it('takes no arguments', async () => {
    const s = setup();
    assert.equal((await main(['x'], s.deps)).code, 2);
    assert.equal(s.calls().length, 0);
  });

  it('has a fixed source URL that no env variable or argument can change', () => {
    assert.equal(SOURCE_URL, 'https://github.com/nordbriselabs/harness');
    assert.doesNotMatch(readFileSync(path.join(BIN, 'sync.mjs'), 'utf8'), /process\.env\.(?!PATH\b)[A-Z_]*(URL|SOURCE|HARNESS)/);
  });
});
