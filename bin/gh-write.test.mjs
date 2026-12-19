// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { HARNESS_REPO, main, readBodyFile } from './gh-write.mjs';

const SHA = 'b'.repeat(40);
const BODY = 'Body text with SECRETBODY inside';

/**
 * Fake gh: `reads` maps exact GET endpoints (or the endpoint without the paging suffix) to
 * responses; `sends` maps "METHOD endpoint" to responses. Every call is recorded.
 * @param {Record<string, any>} [reads] @param {Record<string, any>} [sends] @param {object} [over]
 */
function fake(reads = {}, sends = {}, over = {}) {
  /** @type {any[]} */
  const calls = [];
  const deps = {
    remote: () => 'o/r',
    branch: () => 'claude/feature-x',
    readBody: (/** @type {string} */ f) => { calls.push(['BODY', f]); return BODY; },
    ghJson: async (/** @type {string} */ ep) => {
      calls.push(['GET', ep]);
      const key = ep.replace(/[?&]per_page=100&page=\d+$/, '');
      if (!Object.hasOwn(reads, key)) throw new Error(`gh api ${ep} failed (exit 1)`);
      const v = reads[key];
      return typeof v === 'function' ? v(ep) : v;
    },
    ghSend: async (/** @type {string} */ method, /** @type {string} */ ep, /** @type {any} */ payload) => {
      calls.push([method, ep, payload]);
      const key = `${method} ${ep}`;
      if (!Object.hasOwn(sends, key)) throw new Error(`gh api ${method} ${ep} failed (exit 1)`);
      return sends[key];
    },
    ...over,
  };
  return { deps, calls, writes: () => calls.filter((c) => !['GET', 'BODY'].includes(c[0])) };
}

const botPr = (over = {}) => ({
  number: 5, state: 'open', user: { login: 'nordbrise-agent' },
  head: { ref: 'claude/feature-x', sha: SHA, repo: { full_name: 'o/r' } }, ...over,
});

describe('usage (exit 2)', () => {
  const bad = [
    [], ['nope'], ['issue-create'], ['issue-create', '--title', 't', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title', 't', '--label', 'bug'],
    ['issue-create', '--title', 't', '--title', 'u', '--label', 'bug', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title', 't', '--label', 'bug', '--body-file', '/tmp/b.md', '--body-file', '/tmp/c.md'],
    ['issue-create', '--title', 't', '--label', 'bug', '--body-file', '/tmp/b.md', '--milestone', 'a', '--milestone', 'b'],
    ['issue-create', '--title', 't', '--label', 'bug', '--body-file', '/tmp/b.md', 'extra'],
    ['issue-create', '--title', 't', '--label', 'bug', '--body-file', '/tmp/b.md', '--repo', 'evil/x'],
    ['issue-create', '--title', 't', '--label', 'bug', '--body-file'],
    ['issue-create', '--title', '--label', 'bug', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title=t', '--label', 'bug', '--body-file', '/tmp/b.md'],
    ['issue-create', '-t', 't', '--label', 'bug', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title', '', '--label', 'bug', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title', 'a\nb', '--label', 'bug', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title', 'a\tb', '--label', 'bug', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title', 'x'.repeat(257), '--label', 'bug', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title', 't', '--label', 'autopilot-running', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title', 't', '--label', 'Autopilot-Running', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title', 't', '--label', 'bad/label', '--body-file', '/tmp/b.md'],
    ['issue-create', '--title', 't', '--label', 'x'.repeat(51), '--body-file', '/tmp/b.md'],
    ['harness-issue', '--title', 't', '--body-file', '/tmp/b.md', '--label', 'x'],
    ['harness-issue', '--title', 't', '--body-file', '/tmp/b.md', '--repo', 'evil/x'],
    ['harness-issue', '--title', 't', '--body-file', '/tmp/b.md', 'evil/x'],
    ['comment', '--body-file', '/tmp/b.md'], ['comment', '0', '--body-file', '/tmp/b.md'], ['comment', '05', '--body-file', '/tmp/b.md'],
    ['comment', '3'], ['comment', '3', '4', '--body-file', '/tmp/b.md'], ['comment', '-3', '--body-file', '/tmp/b.md'],
    ['issue-close'], ['issue-close', 'x'], ['issue-close', '3', '4'], ['issue-close', '3', '--state', 'open'],
    ['pr-create', '--title', 't'], ['pr-create', '--title', 't', '--body-file', '/tmp/b.md', '--base', 'x'],
    ['pr-create', '--title', 't', '--body-file', '/tmp/b.md', '--head', 'x'],
    ['pr-close'], ['pr-close', '1.5'], ['pr-update-branch', '3', '4'],
    ['milestone-create'], ['milestone-create', '--title', 't', '--title', 'u'], ['milestone-create', '--title', 't', 'x'],
    ['milestone-close'], ['milestone-close', 'v1'], ['milestone-close', '1', '2'],
  ];
  for (const argv of bad) {
    it(JSON.stringify(argv), async () => {
      const f = fake();
      const r = await main(argv, f.deps);
      assert.equal(r.code, 2);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /usage/);
      assert.equal(f.calls.length, 0);
    });
  }
});

describe('issue-create', () => {
  it('posts title, body and labels to origin', async () => {
    const f = fake({}, { 'POST repos/o/r/issues': { number: 12 } });
    const r = await main(['issue-create', '--title', 'Add login', '--label', 'feature', '--label', 'prio', '--body-file', '/tmp/b.md'], f.deps);
    assert.deepEqual([r.code, r.stdout], [0, 'created #12\n']);
    assert.deepEqual(f.writes(), [['POST', 'repos/o/r/issues', { title: 'Add login', body: BODY, labels: ['feature', 'prio'] }]]);
    assert.deepEqual(f.calls[0], ['BODY', '/tmp/b.md']);
  });
  it('allows adding on-hold and autopilot-stop', async () => {
    const f = fake({}, { 'POST repos/o/r/issues': { number: 1 } });
    const r = await main(['issue-create', '--title', 't', '--label', 'on-hold', '--label', 'autopilot-stop', '--body-file', '/tmp/b.md'], f.deps);
    assert.equal(r.code, 0);
  });
  it('maps --milestone to the number of the open milestone with exactly that title', async () => {
    const f = fake({ 'repos/o/r/milestones?state=open': [{ number: 2, title: 'v1 ' }, { number: 3, title: 'v1' }] }, { 'POST repos/o/r/issues': { number: 9 } });
    const r = await main(['issue-create', '--title', 't', '--label', 'bug', '--milestone', 'v1', '--body-file', '/tmp/b.md'], f.deps);
    assert.equal(r.code, 0);
    assert.equal(f.writes()[0][2].milestone, 3);
  });
  it('fails when no open milestone has that title, without writing', async () => {
    const f = fake({ 'repos/o/r/milestones?state=open': [{ number: 2, title: 'V1' }] });
    const r = await main(['issue-create', '--title', 't', '--label', 'bug', '--milestone', 'v1', '--body-file', '/tmp/b.md'], f.deps);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /issue-create/);
    assert.equal(f.writes().length, 0);
  });
  it('fails on an unexpected response without echoing it', async () => {
    const f = fake({}, { 'POST repos/o/r/issues': { message: 'SECRETPAYLOAD' } });
    const r = await main(['issue-create', '--title', 't', '--label', 'bug', '--body-file', '/tmp/b.md'], f.deps);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.doesNotMatch(r.stderr, /SECRETPAYLOAD|SECRETBODY/);
  });
});

describe('harness-issue', () => {
  it('posts to the fixed harness repo with the computed from: label', async () => {
    const f = fake({}, { [`POST repos/${HARNESS_REPO}/issues`]: { number: 4 } }, { remote: () => 'nordbriselabs/my-app' });
    const r = await main(['harness-issue', '--title', 'Wish', '--body-file', '/tmp/b.md'], f.deps);
    assert.deepEqual([r.code, r.stdout], [0, 'created nordbriselabs/harness#4\n']);
    assert.equal(HARNESS_REPO, 'nordbriselabs/harness');
    assert.deepEqual(f.writes(), [['POST', 'repos/nordbriselabs/harness/issues', { title: 'Wish', body: BODY, labels: ['from:my-app'] }]]);
  });
});

describe('comment', () => {
  it('posts the body to issues/<n>/comments', async () => {
    const f = fake({}, { 'POST repos/o/r/issues/7/comments': { id: 1 } });
    const r = await main(['comment', '7', '--body-file', '/tmp/b.md'], f.deps);
    assert.deepEqual([r.code, r.stdout], [0, 'commented #7\n']);
    assert.deepEqual(f.writes(), [['POST', 'repos/o/r/issues/7/comments', { body: BODY }]]);
  });
  it('fails with exit 1 and a generic message when the write fails', async () => {
    const f = fake();
    const r = await main(['comment', '7', '--body-file', '/tmp/b.md'], f.deps);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^gh-write comment: /);
    assert.doesNotMatch(r.stderr, /SECRETBODY/);
  });
});

describe('issue-close', () => {
  it('closes an issue with state=closed only', async () => {
    const f = fake({ 'repos/o/r/issues/8': { number: 8, state: 'open', title: 't', labels: [] } }, { 'PATCH repos/o/r/issues/8': { number: 8 } });
    const r = await main(['issue-close', '8'], f.deps);
    assert.deepEqual([r.code, r.stdout], [0, 'closed #8\n']);
    assert.deepEqual(f.writes(), [['PATCH', 'repos/o/r/issues/8', { state: 'closed' }]]);
  });
  const founderControlled = {
    'on-hold': { number: 8, title: 't', labels: [{ name: 'On-Hold' }] },
    'autopilot-stop': { number: 8, title: 't', labels: [{ name: 'bug' }, { name: 'AUTOPILOT-STOP' }] },
    'status issue': { number: 8, title: 'Autopilot', labels: [], user: { login: 'nordbrise-agent' } },
    'malformed labels': { number: 8, title: 't', labels: 'on-hold' },
  };
  for (const [name, issue] of Object.entries(founderControlled)) {
    it(`refuses: ${name}`, async () => {
      const f = fake({ 'repos/o/r/issues/8': issue }, { 'PATCH repos/o/r/issues/8': {} });
      const r = await main(['issue-close', '8'], f.deps);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /^gh-write issue-close: /);
      assert.equal(f.writes().length, 0);
    });
  }
  it('closes an issue with ordinary labels (strings or objects)', async () => {
    const f = fake({ 'repos/o/r/issues/8': { number: 8, title: 'Autopilot v2', labels: [{ name: 'bug' }, 'prio'] } }, { 'PATCH repos/o/r/issues/8': {} });
    assert.equal((await main(['issue-close', '8'], f.deps)).code, 0);
  });
  it('refuses a pull request', async () => {
    const f = fake({ 'repos/o/r/issues/8': { number: 8, pull_request: {} } }, { 'PATCH repos/o/r/issues/8': {} });
    const r = await main(['issue-close', '8'], f.deps);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /pull request/);
    assert.equal(f.writes().length, 0);
  });
});

describe('pr-create', () => {
  it('uses the current claude/ branch as head and the default branch as base', async () => {
    const f = fake({ 'repos/o/r': { default_branch: 'main' } }, { 'POST repos/o/r/pulls': { number: 21 } });
    const r = await main(['pr-create', '--title', 'feat: x', '--body-file', '/tmp/b.md'], f.deps);
    assert.deepEqual([r.code, r.stdout], [0, 'created #21\n']);
    assert.deepEqual(f.writes(), [['POST', 'repos/o/r/pulls', { title: 'feat: x', body: BODY, head: 'claude/feature-x', base: 'main' }]]);
  });
  it('refuses a branch outside claude/ and harness sync branches', async () => {
    for (const b of ['claude/harness-sync-abc1234', 'main', 'HEAD', 'feature/x', 'claude/', 'claude/a b', 'claude/x:main']) {
      const f = fake({ 'repos/o/r': { default_branch: 'main' } }, { 'POST repos/o/r/pulls': { number: 21 } }, { branch: () => b });
      const r = await main(['pr-create', '--title', 't', '--body-file', '/tmp/b.md'], f.deps);
      assert.equal(r.code, 1, b);
      assert.equal(f.writes().length, 0, b);
    }
  });
  it('fails when the default branch is unknown', async () => {
    const f = fake({ 'repos/o/r': {} }, { 'POST repos/o/r/pulls': { number: 21 } });
    const r = await main(['pr-create', '--title', 't', '--body-file', '/tmp/b.md'], f.deps);
    assert.equal(r.code, 1);
    assert.equal(f.writes().length, 0);
  });
});

describe('pr-close and pr-update-branch', () => {
  it('closes an open bot PR on a claude/ branch', async () => {
    const f = fake({ 'repos/o/r/pulls/5': botPr() }, { 'PATCH repos/o/r/pulls/5': { number: 5 } });
    const r = await main(['pr-close', '5'], f.deps);
    assert.deepEqual([r.code, r.stdout], [0, 'closed #5\n']);
    assert.deepEqual(f.writes(), [['PATCH', 'repos/o/r/pulls/5', { state: 'closed' }]]);
  });
  it('updates the branch with the head SHA just read', async () => {
    const f = fake({ 'repos/o/r/pulls/5': botPr() }, { 'PUT repos/o/r/pulls/5/update-branch': { message: 'x' } });
    const r = await main(['pr-update-branch', '5'], f.deps);
    assert.deepEqual([r.code, r.stdout], [0, 'updated #5\n']);
    assert.deepEqual(f.writes(), [['PUT', 'repos/o/r/pulls/5/update-branch', { expected_head_sha: SHA }]]);
  });
  const refused = {
    closed: botPr({ state: 'closed' }),
    'other author': botPr({ user: { login: 'Waschndolos' } }),
    dependabot: botPr({ user: { login: 'dependabot[bot]' }, head: { ref: 'dependabot/npm/x', sha: SHA, repo: { full_name: 'o/r' } } }),
    'non-claude branch': botPr({ head: { ref: 'feature/x', sha: SHA, repo: { full_name: 'o/r' } } }),
    'harness sync': botPr({ head: { ref: 'claude/harness-sync-2026-12-13', sha: SHA, repo: { full_name: 'o/r' } } }),
    fork: botPr({ head: { ref: 'claude/x', sha: SHA, repo: { full_name: 'evil/r' } } }),
    'deleted head repo': botPr({ head: { ref: 'claude/x', sha: SHA, repo: null } }),
    'bad sha': botPr({ head: { ref: 'claude/x', sha: 'zz', repo: { full_name: 'o/r' } } }),
    'not an object': [1],
  };
  for (const [name, pr] of Object.entries(refused)) {
    it(`refuses: ${name}`, async () => {
      for (const kind of ['pr-close', 'pr-update-branch']) {
        const f = fake({ 'repos/o/r/pulls/5': pr }, { 'PATCH repos/o/r/pulls/5': {}, 'PUT repos/o/r/pulls/5/update-branch': {} });
        const r = await main([kind, '5'], f.deps);
        assert.equal(r.code, 1, kind);
        assert.equal(f.writes().length, 0, kind);
        assert.match(r.stderr, new RegExp(`^gh-write ${kind}: `));
      }
    });
  }
  it('accepts the bot login in any case', async () => {
    const f = fake({ 'repos/o/r/pulls/5': botPr({ user: { login: 'Nordbrise-Agent' }, head: { ref: 'claude/x', sha: SHA, repo: { full_name: 'O/R' } } }) }, { 'PATCH repos/o/r/pulls/5': {} });
    assert.equal((await main(['pr-close', '5'], f.deps)).code, 0);
  });
});

describe('dependabot-rebase', () => {
  const NOW = Date.parse('2026-12-19T12:00:00Z');
  const depPr = (over = {}) => ({
    number: 7, state: 'open', user: { login: 'dependabot[bot]' }, auto_merge: null,
    head: { ref: 'dependabot/npm_and_yarn/x-1', sha: SHA, repo: { full_name: 'o/r' } }, ...over,
  });
  const botComment = (body, at) => ({ user: { login: 'nordbrise-agent' }, body, created_at: at });
  const run = async (pr, comments = []) => {
    const f = fake({ 'repos/o/r/pulls/7': pr, 'repos/o/r/issues/7/comments': comments },
      { 'POST repos/o/r/issues/7/comments': { id: 1 } }, { now: () => NOW });
    return { f, r: await main(['dependabot-rebase', '7'], f.deps) };
  };

  it('posts exactly "@dependabot rebase" and reads no body file', async () => {
    const { f, r } = await run(depPr());
    assert.deepEqual([r.code, r.stdout], [0, 'rebase requested #7\n']);
    assert.deepEqual(f.writes(), [['POST', 'repos/o/r/issues/7/comments', { body: '@dependabot rebase' }]]);
    assert.ok(!f.calls.some((c) => c[0] === 'BODY'));
  });
  it('asks again once 24 hours have passed, and ignores other comments', async () => {
    const { r } = await run(depPr(), [
      botComment('@dependabot rebase', '2026-12-18T11:59:59Z'),
      botComment('Bericht', '2026-12-19T11:00:00Z'),
      { user: { login: 'someone' }, body: '@dependabot rebase', created_at: '2026-12-19T11:00:00Z' },
    ]);
    assert.equal(r.code, 0);
  });
  it('refuses a second request within 24 hours', async () => {
    const { f, r } = await run(depPr(), [botComment('@dependabot rebase\n', '2026-12-18T12:00:01Z')]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /less than 24 hours/);
    assert.equal(f.writes().length, 0);
  });
  const refused = {
    queued: depPr({ auto_merge: { merge_method: 'squash' } }),
    'auto_merge missing': (() => { const p = depPr(); delete p.auto_merge; return p; })(),
    closed: depPr({ state: 'closed' }),
    'bot PR': depPr({ user: { login: 'nordbrise-agent' }, head: { ref: 'claude/x', sha: SHA, repo: { full_name: 'o/r' } } }),
    'dependabot author on another branch': depPr({ head: { ref: 'claude/x', sha: SHA, repo: { full_name: 'o/r' } } }),
    'other author on a dependabot branch': depPr({ user: { login: 'someone' } }),
    fork: depPr({ head: { ref: 'dependabot/x', sha: SHA, repo: { full_name: 'evil/r' } } }),
    'deleted head repo': depPr({ head: { ref: 'dependabot/x', sha: SHA, repo: null } }),
    'not an object': [1],
  };
  for (const [name, pr] of Object.entries(refused)) {
    it(`refuses: ${name}`, async () => {
      const { f, r } = await run(pr);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /^gh-write dependabot-rebase: /);
      assert.equal(f.writes().length, 0);
    });
  }
  it('fails on an unexpected comment entry without writing', async () => {
    for (const bad of [[null], [{ body: 'x' }], [botComment('@dependabot rebase', 'not a date')]]) {
      const { f, r } = await run(depPr(), bad);
      assert.equal(r.code, 1);
      assert.equal(f.writes().length, 0);
    }
  });
  it('takes exactly one PR number', async () => {
    for (const argv of [['dependabot-rebase'], ['dependabot-rebase', '07'], ['dependabot-rebase', '7', '8'], ['dependabot-rebase', '7', '--body-file', '/tmp/x']]) {
      assert.equal((await main(argv, fake().deps)).code, 2, JSON.stringify(argv));
    }
  });
});

describe('comment refuses Dependabot commands', () => {
  for (const body of ['@dependabot merge', 'Bitte\n@Dependabot squash and merge', 'x @dependabot ignore this major version']) {
    it(JSON.stringify(body), async () => {
      const f = fake({}, { 'POST repos/o/r/issues/7/comments': { id: 1 } }, { readBody: () => body });
      const r = await main(['comment', '7', '--body-file', '/tmp/c.md'], f.deps);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /addresses Dependabot/);
      assert.equal(f.writes().length, 0);
    });
  }
});

describe('milestones', () => {
  it('creates a milestone when no milestone of any state has the title', async () => {
    const f = fake({ 'repos/o/r/milestones?state=all': [{ number: 1, title: 'v0' }] }, { 'POST repos/o/r/milestones': { number: 2 } });
    const r = await main(['milestone-create', '--title', 'v1'], f.deps);
    assert.deepEqual([r.code, r.stdout], [0, 'created milestone 2\n']);
    assert.deepEqual(f.writes(), [['POST', 'repos/o/r/milestones', { title: 'v1' }]]);
  });
  it('refuses a title that exists (also closed)', async () => {
    const f = fake({ 'repos/o/r/milestones?state=all': [{ number: 1, title: 'v1', state: 'closed' }] }, { 'POST repos/o/r/milestones': { number: 2 } });
    const r = await main(['milestone-create', '--title', 'v1'], f.deps);
    assert.equal(r.code, 1);
    assert.equal(f.writes().length, 0);
  });
  it('closes a milestone', async () => {
    const f = fake({}, { 'PATCH repos/o/r/milestones/4': { number: 4 } });
    const r = await main(['milestone-close', '4'], f.deps);
    assert.deepEqual([r.code, r.stdout], [0, 'closed milestone 4\n']);
    assert.deepEqual(f.writes(), [['PATCH', 'repos/o/r/milestones/4', { state: 'closed' }]]);
  });
});

describe('origin repo', () => {
  it('fails with exit 1 when it cannot be determined', async () => {
    const f = fake({}, {}, { remote: () => null });
    const r = await main(['milestone-close', '4'], f.deps);
    assert.equal(r.code, 1);
    assert.equal(f.writes().length, 0);
  });
});

describe('readBodyFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghwrite-'));
  const file = (name, content) => { const p = join(dir, name); writeFileSync(p, content); return p; };
  it('reads a UTF-8 file inside the temp directory', () => {
    assert.equal(readBodyFile(file('ok.md', 'Grüße\n')), 'Grüße\n');
    assert.equal(readBodyFile(file('max.md', 'x'.repeat(65536))).length, 65536);
  });
  it('rejects a symlink, even to a temp file', () => {
    const target = file('target.md', 'x');
    const link = join(dir, 'link.md');
    symlinkSync(target, link);
    assert.throws(() => readBodyFile(link), /symlink/);
  });
  it('rejects files outside the temp directory', () => {
    assert.throws(() => readBodyFile(fileURLToPath(import.meta.url)), /temp directory/);
    assert.throws(() => readBodyFile('/etc/passwd'), /temp directory/);
  });
  it('rejects a directory, a missing file, an empty file, a too big file and invalid UTF-8', () => {
    assert.throws(() => readBodyFile(dir), /regular file/);
    assert.throws(() => readBodyFile(join(dir, 'missing.md')), /cannot be read/);
    assert.throws(() => readBodyFile(file('empty.md', '')), /empty/);
    assert.throws(() => readBodyFile(file('big.md', 'x'.repeat(65537))), /65536/);
    assert.throws(() => readBodyFile(file('bin.md', Buffer.from([0xff, 0xfe, 0x00]))), /UTF-8/);
  });
  it('main uses it by default and never writes on a rejected file', async () => {
    const f = fake({}, { 'POST repos/o/r/issues/7/comments': { id: 1 } });
    const { readBody, ...deps } = f.deps;
    let r = await main(['comment', '7', '--body-file', file('c.md', 'hello')], deps);
    assert.equal(r.code, 0);
    assert.deepEqual(f.writes(), [['POST', 'repos/o/r/issues/7/comments', { body: 'hello' }]]);
    r = await main(['comment', '7', '--body-file', '/etc/passwd'], deps);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^gh-write comment: body file/);
    assert.equal(f.writes().length, 1);
  });
});

describe('CLI process', () => {
  const script = fileURLToPath(new URL('./gh-write.mjs', import.meta.url));
  it('sends the JSON on stdin with --input -, never as an argument', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghwrite-cli-'));
    writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho "$@" > "${dir}/args"\ncat > "${dir}/stdin"\necho '{"id":1}'\n`);
    writeFileSync(join(dir, 'git'), '#!/bin/sh\ncase "$1" in remote) echo https://github.com/o/r.git;; *) echo claude/x;; esac\n');
    chmodSync(join(dir, 'gh'), 0o755);
    chmodSync(join(dir, 'git'), 0o755);
    const body = join(dir, 'body.md');
    writeFileSync(body, '--title "x" $(evil)\n');
    const r = spawnSync(process.execPath, [script, 'comment', '3', '--body-file', body], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'commented #3\n');
    assert.equal(readFileSync(join(dir, 'args'), 'utf8').trim(), 'api -X POST repos/o/r/issues/3/comments --input -');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'stdin'), 'utf8')), { body: '--title "x" $(evil)\n' });
  });
  it('never prints gh output on failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghwrite-cli-'));
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\ncat > /dev/null\necho SECRETPAYLOAD\necho SECRETPAYLOAD >&2\nexit 1\n');
    writeFileSync(join(dir, 'git'), '#!/bin/sh\necho https://github.com/o/r.git\n');
    chmodSync(join(dir, 'gh'), 0o755);
    chmodSync(join(dir, 'git'), 0o755);
    const r = spawnSync(process.execPath, [script, 'milestone-close', '3'], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^gh-write milestone-close: /);
    assert.doesNotMatch(r.stderr, /SECRETPAYLOAD/);
  });
  it('exits 2 on bad usage', () => {
    const r = spawnSync(process.execPath, [script, 'merge', '3'], { encoding: 'utf8' });
    assert.equal(r.status, 2);
  });
});
