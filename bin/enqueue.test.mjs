// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { mergeGate, main } from './enqueue.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const pr = (over = {}) => ({
  author: 'nordbrise-agent', headRef: 'claude/12-x', headSha: SHA, reviewedSha: SHA,
  labels: [], files: ['src/a.ts'], stopIssueLabels: [],
  repo: 'o/r', headRepo: 'o/r', baseRef: 'main', defaultBranch: 'main', ...over,
});

describe('mergeGate', () => {
  it('merges a reviewed bot PR', () => assert.deepEqual(mergeGate(pr()), { merge: true }));
  it('merges a dependabot PR on a dependabot/ branch', () => {
    assert.deepEqual(mergeGate(pr({ author: 'dependabot[bot]', headRef: 'dependabot/npm_and_yarn/x-1' })), { merge: true });
  });
  it('refuses other authors', () => {
    assert.equal(mergeGate(pr({ author: 'Waschndolos' })).merge, false);
    assert.equal(mergeGate(pr({ author: 'mallory' })).merge, false);
  });
  it('refuses a wrong branch prefix for each author', () => {
    assert.equal(mergeGate(pr({ headRef: 'feature/x' })).merge, false);
    assert.equal(mergeGate(pr({ headRef: 'dependabot/x' })).merge, false);
    assert.equal(mergeGate(pr({ author: 'dependabot[bot]', headRef: 'claude/x' })).merge, false);
  });
  it('refuses when the head moved after the review', () => {
    const r = mergeGate(pr({ headSha: OTHER }));
    assert.equal(r.merge, false);
  });
  it('refuses a missing reviewed SHA', () => assert.equal(mergeGate(pr({ reviewedSha: '' , headSha: ''})).merge, false));
  it('refuses on-hold', () => assert.equal(mergeGate(pr({ labels: ['bug', 'on-hold'] })).merge, false));
  it('refuses rule files with the exact reason', () => {
    assert.deepEqual(mergeGate(pr({ files: ['src/a.ts', 'docs/CLAUDE.md'] })), { merge: false, reason: 'founder merges rule files' });
    assert.equal(mergeGate(pr({ files: ['.github/workflows/ci.yml'] })).merge, false);
  });
  it('refuses on autopilot-stop', () => assert.equal(mergeGate(pr({ stopIssueLabels: ['autopilot-stop'] })).merge, false));
  it('refuses a head that is not in this repository, compared case-insensitively', () => {
    assert.deepEqual(mergeGate(pr({ headRepo: 'mallory/r' })), { merge: false, reason: 'head is not in this repository' });
    assert.deepEqual(mergeGate(pr({ headRepo: null })), { merge: false, reason: 'head is not in this repository' });
    assert.deepEqual(mergeGate(pr({ headRepo: 'O/R' })), { merge: true });
  });
  it('refuses a base that is not the default branch', () => {
    assert.deepEqual(mergeGate(pr({ baseRef: 'release' })), { merge: false, reason: 'base is not the default branch' });
    assert.deepEqual(mergeGate(pr({ baseRef: 'Main' })), { merge: false, reason: 'base is not the default branch' });
    assert.deepEqual(mergeGate(pr({ baseRef: 'develop', defaultBranch: 'develop' })), { merge: true });
  });
  it('matches on-hold and autopilot-stop case-insensitively', () => {
    assert.equal(mergeGate(pr({ labels: ['On-Hold'] })).merge, false);
    assert.equal(mergeGate(pr({ labels: ['ON-HOLD'] })).merge, false);
    assert.equal(mergeGate(pr({ stopIssueLabels: ['Autopilot-Stop'] })).merge, false);
    assert.equal(mergeGate(pr({ stopIssueLabels: ['AUTOPILOT-STOP'] })).merge, false);
  });
  it('applies every check to dependabot too', () => {
    const dep = { author: 'dependabot[bot]', headRef: 'dependabot/x' };
    assert.equal(mergeGate(pr({ ...dep, headRepo: 'x/r' })).merge, false);
    assert.equal(mergeGate(pr({ ...dep, baseRef: 'other' })).merge, false);
    const d = { author: 'dependabot[bot]', headRef: 'dependabot/x' };
    assert.equal(mergeGate(pr({ ...d, headSha: OTHER })).merge, false);
    assert.equal(mergeGate(pr({ ...d, labels: ['on-hold'] })).merge, false);
    assert.equal(mergeGate(pr({ ...d, files: ['.github/dependabot.yml'] })).merge, false);
    assert.equal(mergeGate(pr({ ...d, stopIssueLabels: ['autopilot-stop'] })).merge, false);
  });
  it('returns the first failing reason in gate order', () => {
    const r = mergeGate(pr({ author: 'x', headSha: OTHER, labels: ['on-hold'], files: ['CLAUDE.md'], stopIssueLabels: ['autopilot-stop'] }));
    assert.equal(r.merge, false);
    assert.match(/** @type {any} */ (r).reason, /author/);
  });
});

/** Fake gh: routes endpoints to canned responses; records PUTs. */
function fakeDeps(routes, { files = 1 } = {}) {
  /** @type {string[]} */ const puts = [];
  return {
    puts,
    deps: {
      remote: () => 'o/r',
      ghJson: async (/** @type {string} */ e) => {
        for (const [key, val] of Object.entries(routes)) {
          if (key.startsWith('=') ? e === key.slice(1) : e.startsWith(key)) {
            if (val instanceof Error) throw val;
            return typeof val === 'function' ? val(e) : val;
          }
        }
        throw new Error(`gh api ${e} failed (exit 1)`);
      },
      ghPut: async (/** @type {string} */ e) => { puts.push(e); },
    },
  };
}
const prJson = (over = {}) => ({
  state: 'open', user: { login: 'nordbrise-agent' }, head: { ref: 'claude/12-x', sha: SHA, repo: { full_name: 'o/r' } }, base: { ref: 'main' },
  labels: [{ name: 'bug' }], ...over,
});
const file = (n) => ({ filename: `src/f${n}.ts` });
const happy = () => ({
  'repos/o/r/pulls/12/files': [file(1)],
  'repos/o/r/pulls/12': prJson(),
  'repos/o/r/issues?': [{ title: 'Autopilot', labels: [{ name: 'autopilot-running' }] }],
  '=repos/o/r': { default_branch: 'main' },
});

describe('enqueue main', () => {
  it('puts the PR into the queue when the gate passes', async () => {
    const { deps, puts } = fakeDeps(happy());
    const r = await main(['12', SHA], deps);
    assert.equal(r.code, 0);
    assert.deepEqual(puts, ['repos/o/r/pulls/12/ccr/auto_merge']);
  });
  it('exit 2 on bad usage, no calls', async () => {
    const { deps, puts } = fakeDeps(happy());
    for (const argv of [[], ['12'], ['012', SHA], ['12', 'abc'], ['12', SHA, 'x'], ['12', SHA.toUpperCase()]]) {
      assert.equal((await main(argv, deps)).code, 2, JSON.stringify(argv));
    }
    assert.deepEqual(puts, []);
  });
  it('exit 1 with the reason when the gate refuses', async () => {
    const { deps, puts } = fakeDeps({ ...happy(), 'repos/o/r/pulls/12': prJson({ head: { ref: 'claude/x', sha: OTHER, repo: { full_name: 'o/r' } } }) });
    const r = await main(['12', SHA], deps);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /enqueue: /);
    assert.deepEqual(puts, []);
  });
  it('refuses a closed PR', async () => {
    const { deps, puts } = fakeDeps({ ...happy(), 'repos/o/r/pulls/12': prJson({ state: 'closed' }) });
    assert.equal((await main(['12', SHA], deps)).code, 1);
    assert.deepEqual(puts, []);
  });
  it('refuses rule files in the diff, also as rename source', async () => {
    for (const f of [{ filename: 'CLAUDE.md' }, { filename: 'src/x.ts', previous_filename: '.claude/a.md' }]) {
      const { deps, puts } = fakeDeps({ ...happy(), 'repos/o/r/pulls/12/files': [file(1), f] });
      const r = await main(['12', SHA], deps);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /founder merges rule files/);
      assert.deepEqual(puts, []);
    }
  });
  it('refuses on autopilot-stop from any matching Autopilot issue (union), ignoring other issues and PRs', async () => {
    const issues = [
      { title: 'Autopilot', labels: [{ name: 'x' }] },
      { title: 'Autopilot', labels: [{ name: 'autopilot-stop' }] },
    ];
    const { deps, puts } = fakeDeps({ ...happy(), 'repos/o/r/issues?': issues });
    assert.equal((await main(['12', SHA], deps)).code, 1);
    assert.deepEqual(puts, []);
    const other = [{ title: 'autopilot', labels: [{ name: 'autopilot-stop' }] }, { title: 'Autopilot', pull_request: {}, labels: [{ name: 'autopilot-stop' }] }];
    const ok = fakeDeps({ ...happy(), 'repos/o/r/issues?': other });
    assert.equal((await main(['12', SHA], ok.deps)).code, 0);
  });
  it('treats no Autopilot issue as no stop labels', async () => {
    const { deps } = fakeDeps({ ...happy(), 'repos/o/r/issues?': [] });
    assert.equal((await main(['12', SHA], deps)).code, 0);
  });
  it('fails closed when the files list is incomplete or hits the 3000 cap', async () => {
    const page = (p) => Array.from({ length: 100 }, (_, i) => file(p * 100 + i));
    const cap = fakeDeps({ ...happy(), 'repos/o/r/pulls/12/files': (e) => page(Number(/&page=(\d+)/.exec(e)?.[1])) });
    assert.equal((await main(['12', SHA], cap.deps)).code, 1);
    assert.deepEqual(cap.puts, []);
    const err = fakeDeps({ ...happy(), 'repos/o/r/pulls/12/files': (e) => { if (e.includes("&page=2")) throw new Error('gh api failed (exit 1)'); return page(1); } });
    assert.equal((await main(['12', SHA], err.deps)).code, 1);
    assert.deepEqual(err.puts, []);
  });
  it('refuses at exactly 3000 files even if listing is complete', async () => {
    const all = Array.from({ length: 3000 }, (_, i) => file(i));
    const { deps, puts } = fakeDeps({ ...happy(), 'repos/o/r/pulls/12/files': (e) => { const p = Number(/&page=(\d+)/.exec(e)?.[1]); return all.slice((p - 1) * 100, p * 100); } });
    assert.equal((await main(['12', SHA], deps)).code, 1);
    assert.deepEqual(puts, []);
  });
  it('refuses a head from a fork or a deleted fork, and a base that is not the default branch', async () => {
    const cases = [
      [{ head: { ref: 'claude/12-x', sha: SHA, repo: { full_name: 'mallory/r' } } }, /head is not in this repository/],
      [{ head: { ref: 'claude/12-x', sha: SHA, repo: { full_name: 'O/R' } } }, null],
      [{ head: { ref: 'claude/12-x', sha: SHA, repo: null } }, /head is not in this repository/],
      [{ base: { ref: 'release' } }, /base is not the default branch/],
    ];
    for (const [over, reason] of cases) {
      const { deps, puts } = fakeDeps({ ...happy(), 'repos/o/r/pulls/12': prJson(over) });
      const r = await main(['12', SHA], deps);
      if (reason) {
        assert.equal(r.code, 1);
        assert.match(r.stderr, reason);
        assert.deepEqual(puts, []);
      } else {
        assert.equal(r.code, 0, r.stderr);
      }
    }
  });
  it('takes the default branch live', async () => {
    const { deps, puts } = fakeDeps({ ...happy(), '=repos/o/r': { default_branch: 'develop' } });
    const r = await main(['12', SHA], deps);
    assert.match(r.stderr, /base is not the default branch/);
    const ok = fakeDeps({ ...happy(), '=repos/o/r': { default_branch: 'develop' }, 'repos/o/r/pulls/12': prJson({ base: { ref: 'develop' } }) });
    assert.equal((await main(['12', SHA], ok.deps)).code, 0);
    assert.deepEqual(puts, []);
  });
  it('refuses labels in any case', async () => {
    const a = fakeDeps({ ...happy(), 'repos/o/r/pulls/12': prJson({ labels: [{ name: 'On-Hold' }] }) });
    assert.equal((await main(['12', SHA], a.deps)).code, 1);
    const b = fakeDeps({ ...happy(), 'repos/o/r/issues?': [{ title: 'Autopilot', labels: [{ name: 'Autopilot-STOP' }] }] });
    assert.equal((await main(['12', SHA], b.deps)).code, 1);
    assert.deepEqual([...a.puts, ...b.puts], []);
  });
  it('reads the PR again right before the PUT and does not queue when the head moved meanwhile', async () => {
    let reads = 0;
    const { deps, puts } = fakeDeps({
      ...happy(),
      'repos/o/r/pulls/12': () => prJson(++reads === 1 ? {} : { head: { ref: 'claude/12-x', sha: OTHER, repo: { full_name: 'o/r' } } }),
    });
    const r = await main(['12', SHA], deps);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /head/);
    assert.equal(reads, 2);
    assert.deepEqual(puts, []);
  });
  it('does not queue when the second read fails or has a bad shape', async () => {
    for (const second of [new Error('gh api failed (exit 1)'), { nope: 1 }]) {
      let reads = 0;
      const { deps, puts } = fakeDeps({
        ...happy(),
        'repos/o/r/pulls/12': () => { if (++reads === 1) return prJson(); if (second instanceof Error) throw second; return second; },
      });
      assert.equal((await main(['12', SHA], deps)).code, 1);
      assert.deepEqual(puts, []);
    }
  });
  it('queues when the second read still shows the reviewed head', async () => {
    let reads = 0;
    const { deps, puts } = fakeDeps({ ...happy(), 'repos/o/r/pulls/12': () => { reads++; return prJson(); } });
    assert.equal((await main(['12', SHA], deps)).code, 0);
    assert.equal(reads, 2);
    assert.equal(puts.length, 1);
  });
  it('fails closed on malformed responses and API errors, with no PUT', async () => {
    const cases = [
      { 'repos/o/r/pulls/12': { ...prJson(), head: { ref: 'claude/12-x', sha: SHA, repo: 'o/r' } } },
      { 'repos/o/r/pulls/12': { ...prJson(), head: { ref: 'claude/12-x', sha: SHA } } },
      { 'repos/o/r/pulls/12': { ...prJson(), base: null } },
      { '=repos/o/r': { default_branch: 5 } },
      { '=repos/o/r': new Error('gh api failed (exit 1)') },
      { 'repos/o/r/pulls/12': { ...prJson(), user: null } },
      { 'repos/o/r/pulls/12': { ...prJson(), labels: 'x' } },
      { 'repos/o/r/pulls/12/files': [{ nofile: 1 }] },
      { 'repos/o/r/issues?': new Error('gh api issues failed (exit 1)') },
      { 'repos/o/r/issues?': { not: 'array' } },
      { 'repos/o/r/pulls/12': new Error('gh api failed (exit 1)') },
    ];
    for (const c of cases) {
      const { deps, puts } = fakeDeps({ ...happy(), ...c });
      assert.equal((await main(['12', SHA], deps)).code, 1, JSON.stringify(c));
      assert.deepEqual(puts, []);
    }
  });
  it('exit 1 when the repo cannot be determined or the PUT fails', async () => {
    const { deps } = fakeDeps(happy());
    assert.equal((await main(['12', SHA], { ...deps, remote: () => null })).code, 1);
    const r = await main(['12', SHA], { ...deps, ghPut: async () => { throw new Error('gh api PUT failed (exit 1)'); } });
    assert.equal(r.code, 1);
  });
});

describe('enqueue CLI with a gh stub on PATH', () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'enqueue.mjs');
  /** @param {boolean} failPage2 */
  function run(failPage2) {
    const dir = mkdtempSync(path.join(tmpdir(), 'enq-'));
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    const log = path.join(dir, 'calls.log');
    writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const a = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, a.join(' ') + '\\n');
const e = a.find((x) => x.startsWith('repos/')) ?? '';
if (a.includes('PUT')) process.exit(0);
if (e.includes('/files')) { if (${failPage2} && e.includes("&page=2")) { console.error('SECRET-RESPONSE'); process.exit(1); } console.log(JSON.stringify(Array.from({ length: e.includes("&page=1") ? 100 : 1 }, (_, i) => ({ filename: 'src/' + i + '.ts' })))); }
else if (e.includes('/issues')) console.log('[]');
else if (e === 'repos/o/r') console.log(JSON.stringify({ default_branch: 'main' }));
else console.log(JSON.stringify({ state: 'open', user: { login: 'nordbrise-agent' }, head: { ref: 'claude/x', sha: '${SHA}', repo: { full_name: 'o/r' } }, base: { ref: 'main' }, labels: [] }));
`);
    chmodSync(path.join(bin, 'gh'), 0o755);
    spawnSync('git', ['init', '-q', dir]);
    spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/o/r.git']);
    const r = spawnSync(process.execPath, [script, '12', SHA], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    return { r, calls: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  }
  it('queues with squash when the gate passes', () => {
    const { r, calls } = run(false);
    assert.equal(r.status, 0, r.stderr);
    assert.match(calls, /-X PUT repos\/o\/r\/pulls\/12\/ccr\/auto_merge -f merge_method=squash/);
  });
  it('page-2 failure on files: exit 1, no PUT, no response content on stderr', () => {
    const { r, calls } = run(true);
    assert.equal(r.status, 1);
    assert.doesNotMatch(calls, /PUT/);
    assert.doesNotMatch(r.stderr, /SECRET-RESPONSE/);
  });
});
