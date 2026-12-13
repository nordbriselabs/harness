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
const NONCE = 'ab'.repeat(16);
const OTHER_NONCE = 'cd'.repeat(16);
const statusIssue = (over = {}) => ({ number: 7, title: 'Autopilot', user: { login: BOT }, labels: [], ...over });
const allLabels = () => REQUIRED_LABELS.map((name) => ({ name }));
let nextId = 1;
const lockComment = (at, { login = BOT, nonce = OTHER_NONCE, id = nextId++ } = {}) =>
  ({ id, user: { login }, created_at: at, body: `<!-- autopilot-lock: ${at} ${nonce} -->\nLauf gestartet.` });

/**
 * Stateful fake gh. `routes` maps endpoint prefixes (or `=exact`) to read responses. Comments the
 * fake receives by POST are appended to later reads of that issue's comments (unless `onWrite`
 * answers the write itself). `afterOwnComment` lets a test inject a rival comment.
 */
function fake(routes, { onWrite = undefined, afterOwnComment = undefined } = {}) {
  /** @type {{method: string, endpoint: string, fields: [string, string][]}[]} */
  const writes = [];
  /** @type {Record<string, any[]>} */
  const posted = {};
  return {
    writes,
    deps: {
      remote: () => 'o/r',
      now: () => NOW,
      nonce: () => NONCE,
      ghJson: async (/** @type {string} */ e) => {
        for (const [key, val] of Object.entries(routes)) {
          if (key.startsWith('=') ? e === key.slice(1) : e.startsWith(key)) {
            if (val instanceof Error) throw val;
            const data = typeof val === 'function' ? val(e) : val;
            const m = /^repos\/o\/r\/issues\/(\d+)\/comments\?/.exec(e);
            if (m && posted[m[1]] && e.includes('&page=1') && Array.isArray(data) && data.length < 100) return [...data, ...posted[m[1]]];
            return data;
          }
        }
        throw new Error(`gh api ${e} failed (exit 1)`);
      },
      ghWrite: async (/** @type {string} */ method, /** @type {string} */ endpoint, /** @type {[string, string][]} */ fields = []) => {
        writes.push({ method, endpoint, fields });
        if (onWrite) {
          const r = onWrite(method, endpoint, fields);
          if (r instanceof Error) throw r;
          if (r !== undefined) return r;
        }
        const m = /^repos\/o\/r\/issues\/(\d+)\/comments$/.exec(endpoint);
        if (m && method === 'POST') {
          const c = { id: 10_000 + writes.length, user: { login: BOT }, created_at: NOW, body: fields.find(([k]) => k === 'body')?.[1] };
          (posted[m[1]] ??= []).push(c);
          if (afterOwnComment) posted[m[1]].push(afterOwnComment());
          return c;
        }
        return {};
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
const createIssue = (m, e) => (e === 'repos/o/r/issues' ? { number: 9, user: { login: BOT } } : undefined);

describe('run-lock acquire', () => {
  it('acquires a free lock: lock comment with nonce first, then the label, then prints issue and nonce', async () => {
    const { deps, writes } = fake(base());
    const r = await main(['acquire'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, `acquired #7 ${NONCE}\n`);
    assert.deepEqual(writes.map((w) => `${w.method} ${w.endpoint}`), ['POST repos/o/r/issues/7/comments', 'POST repos/o/r/issues/7/labels']);
    const body = field(writes[0], 'body') ?? '';
    assert.ok(body.startsWith(`<!-- autopilot-lock: ${new Date(NOW).toISOString()} ${NONCE} -->\n`), body);
    assert.match(body.split('\n')[1], /Lauf/);
    assert.equal(field(writes[1], 'labels[]'), 'autopilot-running');
  });

  it('uses a random hex nonce from node:crypto by default', async () => {
    const { deps } = fake(base());
    const a = await main(['acquire'], { ...deps, nonce: undefined });
    assert.match(a.stdout, /^acquired #7 [0-9a-f]{32}\n$/);
  });

  it('exits 4 when a rival lock comment is newest after taking the lock', async () => {
    const { deps, writes } = fake(base(), { afterOwnComment: () => lockComment(NOW, { id: 99_999 }) });
    const r = await main(['acquire'], deps);
    assert.equal(r.code, 4);
    assert.equal(r.stdout, 'held\n');
    assert.ok(writes.some((w) => w.endpoint.endsWith('/comments')));
  });

  it('wins a same-second race when its own comment has the higher id', async () => {
    const { deps } = fake(base(), { afterOwnComment: () => lockComment(NOW, { id: 1 }) });
    assert.equal((await main(['acquire'], deps)).code, 0);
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
    const { deps, writes } = fake(base({ 'repos/o/r/issues?': issues, 'repos/o/r/issues/9/comments?': [] }), { onWrite: createIssue });
    const r = await main(['acquire'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, `acquired #9 ${NONCE}\n`);
    assert.equal(writes[0].endpoint, 'repos/o/r/issues');
  });

  it('creates the status issue with a German body when there is none', async () => {
    const { deps, writes } = fake(base({ 'repos/o/r/issues?': [], 'repos/o/r/issues/9/comments?': [] }), { onWrite: createIssue });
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
      const { deps } = fake(base({ 'repos/o/r/issues?': [] }), { onWrite: (m, e) => (e === 'repos/o/r/issues' ? resp : undefined) });
      assert.equal((await main(['acquire'], deps)).code, 1, JSON.stringify(resp));
    }
  });

  it('uses the oldest matching status issue when there are several', async () => {
    const { deps } = fake(base({ 'repos/o/r/issues?': [statusIssue({ number: 12 }), statusIssue()], 'repos/o/r/issues/12/comments?': new Error('x') }));
    const r = await main(['acquire'], deps);
    assert.equal(r.stdout, `acquired #7 ${NONCE}\n`);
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

  it('exits 3 with "stopped" on autopilot-stop in any case, before any write (labels included)', async () => {
    for (const name of ['autopilot-stop', 'Autopilot-STOP']) {
      const { deps, writes } = fake(base({ 'repos/o/r/issues?': [statusIssue({ labels: [{ name }] })], 'repos/o/r/labels?': [] }));
      const r = await main(['acquire'], deps);
      assert.equal(r.code, 3);
      assert.equal(r.stdout, 'stopped\n');
      assert.deepEqual(writes, []);
    }
  });

  it('exits 4 with "held" when a run holds the lock, without writes', async () => {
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
      lockComment(minutesAgo(10), { login: 'mallory' }),
      { id: 50, user: { login: BOT }, created_at: minutesAgo(5), body: 'Bericht: <!-- autopilot-lock: x -->' },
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
      { 'repos/o/r/issues/7/comments?': [{ id: 1, user: { login: BOT }, created_at: 5, body: '<!-- autopilot-lock: x y -->' }] },
      { 'repos/o/r/issues/7/comments?': [{ user: { login: BOT }, created_at: minutesAgo(400), body: `<!-- autopilot-lock: x ${NONCE} -->` }] },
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
    const { deps } = fake(base(), { onWrite: () => new Error('gh api POST failed (exit 1)') });
    assert.equal((await main(['acquire'], deps)).code, 1);
    assert.equal((await main(['acquire'], { ...fake(base()).deps, remote: () => null })).code, 1);
  });
});

describe('run-lock release <nonce>', () => {
  const running = (comments) => base({
    'repos/o/r/issues?': [statusIssue({ labels: [{ name: 'Autopilot-Running' }] })],
    'repos/o/r/issues/7/comments?': comments,
  });
  it('removes the label when the newest bot lock comment carries the nonce', async () => {
    const { deps, writes } = fake(running([lockComment(minutesAgo(300)), lockComment(minutesAgo(30), { nonce: NONCE })]));
    const r = await main(['release', NONCE], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'released\n');
    assert.deepEqual(writes.map((w) => `${w.method} ${w.endpoint}`), ['DELETE repos/o/r/issues/7/labels/Autopilot-Running']);
  });
  it('says "not owner" and leaves the label when another run locked later', async () => {
    const { deps, writes } = fake(running([lockComment(minutesAgo(30), { nonce: NONCE }), lockComment(minutesAgo(5))]));
    const r = await main(['release', NONCE], deps);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, 'not owner\n');
    assert.deepEqual(writes, []);
  });
  it('ignores lock comments by other authors', async () => {
    const { deps, writes } = fake(running([lockComment(minutesAgo(30), { nonce: NONCE }), lockComment(minutesAgo(5), { login: 'mallory' })]));
    assert.equal((await main(['release', NONCE], deps)).stdout, 'released\n');
    assert.equal(writes.length, 1);
  });
  it('is fine when the label or the issue is already gone', async () => {
    for (const issues of [[statusIssue()], []]) {
      const { deps, writes } = fake(base({ 'repos/o/r/issues?': issues, 'repos/o/r/issues/7/comments?': [lockComment(minutesAgo(5), { nonce: NONCE })] }));
      const r = await main(['release', NONCE], deps);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(writes, []);
    }
  });
  it('exit 1 when the API fails', async () => {
    const { deps } = fake(base({ 'repos/o/r/issues?': new Error('x') }));
    assert.equal((await main(['release', NONCE], deps)).code, 1);
  });
});

describe('run-lock alert', () => {
  it('guard: adds autopilot-stop and posts the fixed German comment with a marker', async () => {
    const { deps, writes } = fake(base());
    const r = await main(['alert', 'guard'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'alerted #7\n');
    const label = writes.find((w) => w.endpoint === 'repos/o/r/issues/7/labels');
    assert.equal(label && field(label, 'labels[]'), 'autopilot-stop');
    const comment = writes.find((w) => w.endpoint === 'repos/o/r/issues/7/comments');
    assert.equal(field(comment, 'body'), '<!-- autopilot-alert: guard -->\nGuard nicht aktiv – Lauf abgebrochen, keine Änderungen. Bitte die Autopilot-Umgebung prüfen (HARNESS_AUTONOMOUS=1). Der Autopilot bleibt gestoppt, bis du das Label autopilot-stop entfernst.');
  });
  it('error: posts the fixed comment and adds no label', async () => {
    const { deps, writes } = fake(base());
    const r = await main(['alert', 'error'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(writes.map((w) => w.endpoint), ['repos/o/r/issues/7/comments']);
    assert.equal(field(writes[0], 'body'), '<!-- autopilot-alert: error -->\nLauf mit Fehler abgebrochen, keine weiteren Änderungen.');
  });
  it('creates the status issue when it is missing', async () => {
    const { deps, writes } = fake(base({ 'repos/o/r/issues?': [] }), { onWrite: createIssue });
    const r = await main(['alert', 'error'], deps);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'alerted #9\n');
    assert.deepEqual(writes.map((w) => w.endpoint), ['repos/o/r/issues', 'repos/o/r/issues/9/comments']);
  });
  it('reads no comments', async () => {
    const { deps } = fake(base({ 'repos/o/r/issues/7/comments?': new Error('must not read') }));
    assert.equal((await main(['alert', 'guard'], deps)).code, 0);
  });
  it('exit 1 when a write fails', async () => {
    const { deps } = fake(base(), { onWrite: () => new Error('x') });
    assert.equal((await main(['alert', 'error'], deps)).code, 1);
  });
});

describe('run-lock usage', () => {
  it('exit 2 on bad usage, without calls', async () => {
    const bad = [[], ['wat'], ['acquire', 'x'], ['release'], ['release', 'xyz'], ['release', NONCE, 'x'], ['release', NONCE.toUpperCase()],
      ['alert'], ['alert', 'other'], ['alert', 'guard', 'x'], ['alert', 'Guard nicht aktiv']];
    for (const argv of bad) {
      const { deps, writes } = fake(base());
      const r = await main(argv, deps);
      assert.equal(r.code, 2, JSON.stringify(argv));
      assert.deepEqual(writes, []);
    }
  });
});

describe('run-lock CLI with a gh stub on PATH', () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run-lock.mjs');
  /** @param {string[]} args @param {{failComments?: boolean, labels?: string[], comments?: any[]}} [opt] */
  function run(args, opt = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'runlock-'));
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    const log = path.join(dir, 'calls.log');
    const state = path.join(dir, 'comments.json');
    writeFileSync(state, JSON.stringify(opt.comments ?? []));
    const issue = { number: 7, title: 'Autopilot', user: { login: BOT }, labels: (opt.labels ?? []).map((name) => ({ name })) };
    writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const a = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
const e = a.find((x) => x.startsWith('repos/')) ?? '';
const method = a.includes('-X') ? a[a.indexOf('-X') + 1] : 'GET';
const comments = JSON.parse(readFileSync(${JSON.stringify(state)}, 'utf8'));
if (method === 'POST' && e === 'repos/o/r/issues/7/comments') {
  const body = a[a.indexOf('-f') + 1].slice('body='.length);
  comments.push({ id: 500 + comments.length, user: { login: '${BOT}' }, created_at: new Date().toISOString(), body });
  writeFileSync(${JSON.stringify(state)}, JSON.stringify(comments));
}
if (method !== 'GET') { console.log('{}'); process.exit(0); }
if (e.startsWith('repos/o/r/issues?')) console.log(JSON.stringify([${JSON.stringify(issue)}]));
else if (e.startsWith('repos/o/r/labels?')) console.log(JSON.stringify([]));
else if (e.startsWith('repos/o/r/issues/7/comments?')) { if (${!!opt.failComments}) { console.error('SECRET-RESPONSE'); console.log('SECRET-RESPONSE'); process.exit(1); } console.log(JSON.stringify(comments)); }
else process.exit(1);
`);
    chmodSync(path.join(bin, 'gh'), 0o755);
    spawnSync('git', ['init', '-q', dir]);
    spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/o/r.git']);
    const r = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    return { r, calls };
  }
  it('acquire: creates labels, posts the lock comment with a nonce, sets the label', () => {
    const { r, calls } = run(['acquire']);
    assert.equal(r.status, 0, r.stderr);
    const m = /^acquired #7 ([0-9a-f]{32})\n$/.exec(r.stdout);
    assert.ok(m, r.stdout);
    const writes = calls.filter((a) => a.includes('-X'));
    assert.equal(writes.filter((a) => a.includes('repos/o/r/labels')).length, REQUIRED_LABELS.length);
    assert.ok(writes.some((a) => a.includes('repos/o/r/issues/7/labels') && a.includes('labels[]=autopilot-running')));
    const comment = writes.find((a) => a.includes('repos/o/r/issues/7/comments'));
    assert.ok(comment, 'lock comment posted');
    assert.ok(comment.some((/** @type {string} */ x) => x.startsWith('body=<!-- autopilot-lock: ') && x.includes(` ${m[1]} -->`)));
  });
  it('acquire: an API failure exits 1 without echoing response content', () => {
    const { r, calls } = run(['acquire'], { failComments: true });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.doesNotMatch(r.stderr, /SECRET/);
    assert.ok(!calls.some((a) => a.includes('repos/o/r/issues/7/comments') && a.includes('-X')));
  });
  it('release <nonce>: deletes the label', () => {
    const { r, calls } = run(['release', NONCE], { labels: ['autopilot-running'], comments: [lockComment(minutesAgo(5), { nonce: NONCE })] });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(calls.some((a) => a.includes('DELETE') && a.includes('repos/o/r/issues/7/labels/autopilot-running')));
  });
  it('alert guard: sets autopilot-stop and comments', () => {
    const { r, calls } = run(['alert', 'guard']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(calls.some((a) => a.includes('repos/o/r/issues/7/labels') && a.includes('labels[]=autopilot-stop')));
    assert.ok(calls.some((a) => a.includes('repos/o/r/issues/7/comments') && a.includes('-X')));
  });
});
