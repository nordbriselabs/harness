// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { lockState, main, REQUIRED_LABELS } from './run-lock.mjs';

const NOW = '2026-12-13T12:00:00Z';
const minutesAgo = (m) => new Date(Date.parse(NOW) - m * 60_000).toISOString();

describe('lockState', () => {
  it('is free without the label', () => {
    assert.equal(lockState({ labels: [], lockSetAt: null, now: NOW }), 'free');
    assert.equal(lockState({ labels: ['bug'], lockSetAt: minutesAgo(5), now: NOW }), 'free');
  });
  it('is held when the lock was set 2 h 59 min ago', () => {
    assert.equal(lockState({ labels: ['autopilot-running'], lockSetAt: minutesAgo(179), now: NOW }), 'held');
  });
  it('is stale when the lock was set 3 h 01 min ago', () => {
    assert.equal(lockState({ labels: ['autopilot-running'], lockSetAt: minutesAgo(181), now: NOW }), 'stale');
  });
  it('is still held at exactly 3 h (stale means older than 3 h)', () => {
    assert.equal(lockState({ labels: ['autopilot-running'], lockSetAt: minutesAgo(180), now: NOW }), 'held');
  });
  it('matches the label case-insensitively', () => {
    assert.equal(lockState({ labels: ['Autopilot-Running'], lockSetAt: minutesAgo(10), now: NOW }), 'held');
  });
  it('treats a label without a known or parseable lock time as stale', () => {
    assert.equal(lockState({ labels: ['autopilot-running'], lockSetAt: null, now: NOW }), 'stale');
    assert.equal(lockState({ labels: ['autopilot-running'], lockSetAt: 'garbage', now: NOW }), 'stale');
  });
  it('treats a lock time in the future (clock skew) as held', () => {
    assert.equal(lockState({ labels: ['autopilot-running'], lockSetAt: minutesAgo(-10), now: NOW }), 'held');
  });
  it('throws on an invalid now', () => {
    assert.throws(() => lockState({ labels: [], lockSetAt: null, now: 'nope' }));
  });
});

const BOT = 'nordbrise-agent';
const statusIssue = (over = {}) => ({ number: 7, title: 'Autopilot', user: { login: BOT }, labels: [], ...over });
const allLabels = () => REQUIRED_LABELS.map((name) => ({ name }));
const lockComment = (at, login = BOT) => ({ user: { login }, created_at: at, body: `<!-- autopilot-lock: ${at} -->\nLauf gestartet.` });

/**
 * Fake gh. `routes` maps endpoint prefixes (or `=exact`) to responses for reads; writes are recorded
 * and answered by `onWrite`.
 */
function fake(routes, onWrite = () => ({})) {
  /** @type {{method: string, endpoint: string, fields: [string, string][]}[]} */
  const writes = [];
  return {
    writes,
    deps: {
      remote: () => 'o/r',
      now: () => NOW,
      ghJson: async (/** @type {string} */ e) => {
        for (const [key, val] of Object.entries(routes)) {
          if (key.startsWith('=') ? e === key.slice(1) : e.startsWith(key)) {
            if (val instanceof Error) throw val;
            return typeof val === 'function' ? val(e) : val;
          }
        }
        throw new Error(`gh api ${e} failed (exit 1)`);
      },
      ghWrite: async (/** @type {string} */ method, /** @type {string} */ endpoint, /** @type {[string, string][]} */ fields = []) => {
        writes.push({ method, endpoint, fields });
        const r = onWrite(method, endpoint, fields);
        if (r instanceof Error) throw r;
        return r;
      },
    },
  };
}
const base = (over = {}) => ({
  'repos/o/r/issues?': [statusIssue()],
  'repos/o/r/labels?': allLabels(),
  'repos/o/r/issues/7/comments?': [],
  ...over,
});
const field = (w, k) => w.fields.find(([key]) => key === k)?.[1];

describe('run-lock acquire', () => {
  it('acquires a free lock: adds the label, posts the lock comment, prints the issue', async () => {
    const { deps, writes } = fake(base());
    const r = await main(['acquire'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'acquired #7\n');
    assert.deepEqual(writes.map((w) => `${w.method} ${w.endpoint}`), ['POST repos/o/r/issues/7/labels', 'POST repos/o/r/issues/7/comments']);
    assert.equal(field(writes[0], 'labels[]'), 'autopilot-running');
    const body = field(writes[1], 'body') ?? '';
    assert.ok(body.startsWith(`<!-- autopilot-lock: ${new Date(NOW).toISOString()} -->\n`), body);
    assert.match(body.split('\n')[1], /Lauf/);
  });

  it('asks only for open issues created by the bot, and paginates', async () => {
    /** @type {string[]} */ const seen = [];
    const page1 = Array.from({ length: 100 }, (_, i) => ({ number: 100 + i, title: 'x', user: { login: BOT }, labels: [] }));
    const { deps } = fake(base({
      'repos/o/r/issues?': (e) => { seen.push(e); return e.includes('&page=1') ? page1 : [statusIssue()]; },
    }));
    const r = await main(['acquire'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.match(seen[0], /state=open/);
    assert.match(seen[0], /creator=nordbrise-agent/);
    assert.equal(seen.length, 2);
  });

  it('ignores PRs, other titles and other authors when looking for the status issue', async () => {
    const issues = [
      { number: 1, title: 'Autopilot', user: { login: BOT }, pull_request: {}, labels: [{ name: 'autopilot-stop' }] },
      { number: 2, title: 'autopilot', user: { login: BOT }, labels: [{ name: 'autopilot-stop' }] },
      { number: 3, title: 'Autopilot', user: { login: 'mallory' }, labels: [{ name: 'autopilot-stop' }] },
      { number: 4, title: 'Autopilot ', user: { login: BOT }, labels: [{ name: 'autopilot-stop' }] },
    ];
    const { deps, writes } = fake(base({ 'repos/o/r/issues?': issues, 'repos/o/r/issues/9/comments?': [] }), (m, e) => (e === 'repos/o/r/issues' ? { number: 9, user: { login: BOT } } : {}));
    const r = await main(['acquire'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'acquired #9\n');
    assert.equal(writes[0].endpoint, 'repos/o/r/issues');
  });

  it('creates the status issue with a German body when there is none', async () => {
    const { deps, writes } = fake(base({ 'repos/o/r/issues?': [], 'repos/o/r/issues/9/comments?': [] }), (m, e) => (e === 'repos/o/r/issues' ? { number: 9, user: { login: BOT } } : {}));
    const r = await main(['acquire'], deps);
    assert.equal(r.code, 0, r.stderr);
    const create = writes[0];
    assert.equal(create.method, 'POST');
    assert.equal(field(create, 'title'), 'Autopilot');
    assert.match(field(create, 'body') ?? '', /autopilot-stop/);
    assert.match(field(create, 'body') ?? '', /Lauf|Läufe/);
  });

  it('fails when the created issue is not by the bot or has no number', async () => {
    for (const resp of [{ number: 9, user: { login: 'someone' } }, { user: { login: BOT } }, null]) {
      const { deps } = fake(base({ 'repos/o/r/issues?': [] }), (m, e) => (e === 'repos/o/r/issues' ? resp : {}));
      assert.equal((await main(['acquire'], deps)).code, 1, JSON.stringify(resp));
    }
  });

  it('uses the oldest matching status issue when there are several', async () => {
    const { deps } = fake(base({ 'repos/o/r/issues?': [statusIssue({ number: 12 }), statusIssue()], 'repos/o/r/issues/12/comments?': new Error('x') }));
    const r = await main(['acquire'], deps);
    assert.equal(r.stdout, 'acquired #7\n');
  });

  it('creates missing labels (case-insensitive compare), paginating the label list', async () => {
    /** @type {string[]} */ const seen = [];
    const page1 = Array.from({ length: 100 }, (_, i) => ({ name: `other-${i}` }));
    const { deps, writes } = fake(base({
      'repos/o/r/labels?': (e) => { seen.push(e); return e.includes('&page=1') ? page1 : [{ name: 'BUG' }, { name: 'idea' }]; },
    }));
    const r = await main(['acquire'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(seen.length, 2);
    const created = writes.filter((w) => w.endpoint === 'repos/o/r/labels').map((w) => field(w, 'name'));
    assert.deepEqual(created.sort(), REQUIRED_LABELS.filter((l) => l !== 'bug' && l !== 'idea').sort());
    for (const w of writes.filter((x) => x.endpoint === 'repos/o/r/labels')) assert.match(field(w, 'color') ?? '', /^[0-9a-f]{6}$/);
  });

  it('requires exactly the plan labels, without the from:<repo> pattern', () => {
    assert.deepEqual([...REQUIRED_LABELS].sort(), ['autopilot-running', 'autopilot-stop', 'bug', 'chore', 'feature', 'idea', 'milestone-proposal', 'on-hold', 'prio']);
  });

  it('exits 3 with "stopped" on autopilot-stop in any case, without taking the lock', async () => {
    for (const name of ['autopilot-stop', 'Autopilot-STOP']) {
      const { deps, writes } = fake(base({ 'repos/o/r/issues?': [statusIssue({ labels: [{ name }] })] }));
      const r = await main(['acquire'], deps);
      assert.equal(r.code, 3);
      assert.equal(r.stdout, 'stopped\n');
      assert.deepEqual(writes, []);
    }
  });

  it('exits 4 with "held" when a run holds the lock', async () => {
    const { deps, writes } = fake(base({
      'repos/o/r/issues?': [statusIssue({ labels: [{ name: 'autopilot-running' }] })],
      'repos/o/r/issues/7/comments?': [lockComment(minutesAgo(179))],
    }));
    const r = await main(['acquire'], deps);
    assert.equal(r.code, 4);
    assert.equal(r.stdout, 'held\n');
    assert.deepEqual(writes, []);
  });

  it('takes over a stale lock', async () => {
    const { deps, writes } = fake(base({
      'repos/o/r/issues?': [statusIssue({ labels: [{ name: 'autopilot-running' }] })],
      'repos/o/r/issues/7/comments?': [lockComment(minutesAgo(181))],
    }));
    const r = await main(['acquire'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(writes.some((w) => w.endpoint === 'repos/o/r/issues/7/comments'));
  });

  it('takes the lock time from the newest bot lock comment only', async () => {
    const comments = [
      lockComment(minutesAgo(10), 'mallory'),
      { user: { login: BOT }, created_at: minutesAgo(5), body: 'Bericht: <!-- autopilot-lock: x -->' },
      lockComment(minutesAgo(300)),
      lockComment(minutesAgo(200)),
    ];
    const { deps } = fake(base({
      'repos/o/r/issues?': [statusIssue({ labels: [{ name: 'autopilot-running' }] })],
      'repos/o/r/issues/7/comments?': comments,
    }));
    assert.equal((await main(['acquire'], deps)).code, 0, 'stale: newest bot lock is 200 min old');
    const held = fake(base({
      'repos/o/r/issues?': [statusIssue({ labels: [{ name: 'autopilot-running' }] })],
      'repos/o/r/issues/7/comments?': [lockComment(minutesAgo(300)), lockComment(minutesAgo(30))],
    }));
    assert.equal((await main(['acquire'], held.deps)).code, 4);
  });

  it('fails closed with a generic message on API errors and bad shapes', async () => {
    const cases = [
      { 'repos/o/r/issues?': new Error('gh api issues failed (exit 1)') },
      { 'repos/o/r/issues?': { not: 'array' } },
      { 'repos/o/r/issues?': [statusIssue({ labels: 'x' })] },
      { 'repos/o/r/labels?': new Error('gh api labels failed (exit 1)') },
      { 'repos/o/r/labels?': [{ nope: 1 }] },
      { 'repos/o/r/issues/7/comments?': (e) => { if (e.includes('&page=2')) throw new Error('x'); return Array.from({ length: 100 }, () => lockComment(minutesAgo(1))); } },
      { 'repos/o/r/issues/7/comments?': [{ user: { login: BOT }, created_at: 5, body: '<!-- autopilot-lock: x -->' }] },
    ];
    for (const c of cases) {
      const { deps, writes } = fake(base(c));
      const r = await main(['acquire'], deps);
      assert.equal(r.code, 1, JSON.stringify(c));
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /^run-lock: /);
      assert.ok(!writes.some((w) => w.endpoint.includes('/issues/7/')), 'no lock writes after a failure');
    }
  });

  it('exit 1 when a write fails or the repo is unknown', async () => {
    const { deps } = fake(base(), () => new Error('gh api POST failed (exit 1)'));
    assert.equal((await main(['acquire'], deps)).code, 1);
    assert.equal((await main(['acquire'], { ...fake(base()).deps, remote: () => null })).code, 1);
  });
});

describe('run-lock release', () => {
  it('removes the label', async () => {
    const { deps, writes } = fake(base({ 'repos/o/r/issues?': [statusIssue({ labels: [{ name: 'Autopilot-Running' }] })] }));
    const r = await main(['release'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(writes.map((w) => `${w.method} ${w.endpoint}`), ['DELETE repos/o/r/issues/7/labels/Autopilot-Running']);
  });
  it('is fine when the label or the issue is already gone', async () => {
    for (const issues of [[statusIssue()], []]) {
      const { deps, writes } = fake(base({ 'repos/o/r/issues?': issues }));
      const r = await main(['release'], deps);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(writes, []);
    }
  });
  it('exit 1 when the API fails', async () => {
    const { deps } = fake(base({ 'repos/o/r/issues?': new Error('x') }));
    assert.equal((await main(['release'], deps)).code, 1);
  });
});

describe('run-lock usage', () => {
  it('exit 2 on bad usage, without calls', async () => {
    for (const argv of [[], ['wat'], ['acquire', 'x'], ['release', '1']]) {
      const { deps, writes } = fake(base());
      const r = await main(argv, deps);
      assert.equal(r.code, 2, JSON.stringify(argv));
      assert.deepEqual(writes, []);
    }
  });
});

describe('run-lock CLI with a gh stub on PATH', () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run-lock.mjs');
  /** @param {string} cmd @param {{failComments?: boolean, labels?: string[]}} [opt] */
  function run(cmd, opt = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'runlock-'));
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    const log = path.join(dir, 'calls.log');
    const issue = { number: 7, title: 'Autopilot', user: { login: BOT }, labels: (opt.labels ?? []).map((name) => ({ name })) };
    writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const a = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
const e = a.find((x) => x.startsWith('repos/')) ?? '';
const method = a.includes('-X') ? a[a.indexOf('-X') + 1] : 'GET';
if (method !== 'GET') { console.log('{}'); process.exit(0); }
if (e.startsWith('repos/o/r/issues?')) console.log(JSON.stringify([${JSON.stringify(issue)}]));
else if (e.startsWith('repos/o/r/labels?')) console.log(JSON.stringify([]));
else if (e.startsWith('repos/o/r/issues/7/comments?')) { if (${!!opt.failComments}) { console.error('SECRET-RESPONSE'); console.log('SECRET-RESPONSE'); process.exit(1); } console.log('[]'); }
else process.exit(1);
`);
    chmodSync(path.join(bin, 'gh'), 0o755);
    spawnSync('git', ['init', '-q', dir]);
    spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/o/r.git']);
    const r = spawnSync(process.execPath, [script, cmd], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    return { r, calls };
  }
  it('acquire: creates labels, sets the label and posts the lock comment through gh api', () => {
    const { r, calls } = run('acquire');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'acquired #7\n');
    const writes = calls.filter((a) => a.includes('-X'));
    assert.equal(writes.filter((a) => a.includes('repos/o/r/labels')).length, REQUIRED_LABELS.length);
    assert.ok(writes.some((a) => a.includes('repos/o/r/issues/7/labels') && a.includes('labels[]=autopilot-running')));
    const comment = writes.find((a) => a.includes('repos/o/r/issues/7/comments'));
    assert.ok(comment, 'lock comment posted');
    assert.ok(comment.some((/** @type {string} */ x) => x.startsWith('body=<!-- autopilot-lock: ')));
  });
  it('acquire: an API failure exits 1 without echoing response content', () => {
    const { r, calls } = run('acquire', { failComments: true });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.doesNotMatch(r.stderr, /SECRET/);
    assert.ok(!calls.some((a) => a.includes('repos/o/r/issues/7/comments') && a.includes('-X')));
  });
  it('release: deletes the label', () => {
    const { r, calls } = run('release', { labels: ['autopilot-running'] });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(calls.some((a) => a.includes('DELETE') && a.includes('repos/o/r/issues/7/labels/autopilot-running')));
  });
});
