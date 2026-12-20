// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { decide, isActive, splitCommand } from './guard.mjs';
import { isRulePath } from './rule-paths.mjs';

const SHA = 'a'.repeat(40);
const ACTIVE = { HARNESS_AUTONOMOUS: '1', HOME: '/home/u' };

/** @param {object} [over] */
function makeDeps(over = {}) {
  return {
    env: ACTIVE,
    projectDir: '/repo',
    currentBranch: () => 'claude/x',
    repo: () => 'o/r',
    ...over,
  };
}

/** @param {string} command @param {any} [deps] */
const bash = (command, deps = makeDeps()) => decide({ tool_name: 'Bash', tool_input: { command } }, deps);

/** @param {string} command @param {any} [deps] */
function blocked(command, deps) {
  const v = bash(command, deps);
  assert.equal(v.allow, false, `expected block: ${command}`);
  return v.allow ? '' : v.reason;
}
/** @param {string} command @param {any} [deps] */
function allowed(command, deps) {
  const v = bash(command, deps);
  assert.equal(v.allow, true, `expected allow: ${command} – ${v.allow ? '' : v.reason}`);
}

describe('isActive', () => {
  it('is active only with HARNESS_AUTONOMOUS=1 (R1)', () => {
    assert.equal(isActive({ CLAUDE_CODE_REMOTE: 'true' }), false);
    assert.equal(isActive({ HARNESS_AUTONOMOUS: '1' }), true);
    assert.equal(isActive({ CLAUDE_CODE_REMOTE: 'true', HARNESS_AUTONOMOUS: '1' }), true);
    assert.equal(isActive({}), false);
    assert.equal(isActive({ CLAUDE_CODE_REMOTE: 'false', HARNESS_AUTONOMOUS: '0' }), false);
  });
});

describe('shell parsing', () => {
  it('splits segments, removes quotes and drops redirects and comments', () => {
    assert.deepEqual(
      splitCommand(`cd x && git "pu"sh origin 'claude/a b'; echo 1 2>&1 >out.txt | cat # note`).map((s) => s.words),
      [['cd', 'x'], ['git', 'push', 'origin', 'claude/a b'], ['echo', '1'], ['cat']],
    );
  });
  it('splits subshells and newlines', () => {
    assert.deepEqual(
      splitCommand(`(cd x && ls)\ncat f.md\necho done`).map((s) => s.words),
      [['cd', 'x'], ['ls'], ['cat', 'f.md'], ['echo', 'done']],
    );
  });
});

describe('allowed commands', () => {
  for (const c of [
    'git push -u origin HEAD',
    'git push origin HEAD:claude/x 2>&1',
    'gh api repos/o/r/issues -f title=t',
    'npm test',
    'git status && git diff origin/main...HEAD',
    'git commit -m "merge main into branch"',
    'git log --oneline | head -5',
    'grep -rn "gh api" src',
    'node .claude/harness/bin/gh-write.mjs pr-create --title t --body-file /tmp/body.md',
    'node .claude/harness/bin/gh-read.mjs diff 3',
    'node .claude/harness/bin/gh-read.mjs checks 3',
    'node .claude/harness/bin/gh-write.mjs comment 3 --body-file /tmp/c.md',
    'gh auth status',
    'gh api repos/o/r/branches',
    'gh api -X POST repos/o/r/issues/3/labels -f "labels[]=prio"',
    'gh api repos/o/r/issues/3/comments -F body=@/tmp/comment.md',
    'gh api repos/o/r/milestones -f title=M1',
    'node .claude/harness/bin/gh-read.mjs comments 3',
    'node --test bin/gh-read.test.mjs',
  ]) {
    it(`allows ${c}`, () => allowed(c));
  }
});

describe('git push', () => {
  it('allows the current claude/ branch and fully qualified claude/ branches', () => {
    allowed('git push origin claude/12-foo', makeDeps({ currentBranch: () => 'claude/12-foo' }));
    allowed('git push origin refs/heads/claude/y');
    allowed('git push origin HEAD:refs/heads/claude/y');
    allowed('git push origin HEAD:claude/y');
    allowed('git push');
  });
  it('blocks a bare claude/ name that is not the current branch (could be a tag, R7)', () => {
    blocked('git push origin claude/y');
    blocked('git push origin claude/a:claude/b');
    blocked('git push origin v1:refs/tags/claude/x');
  });
  it('blocks main, tags, force and deletes', () => {
    blocked('git push origin main');
    blocked('git push origin HEAD:main');
    blocked('git push origin claude/x:main');
    blocked('git push -u origin HEAD', makeDeps({ currentBranch: () => 'main' }));
    blocked('git push', makeDeps({ currentBranch: () => 'feature/x' }));
    blocked('git push', makeDeps({ currentBranch: () => { throw new Error('no repo'); } }));
    blocked('git push origin v1.0');
    blocked('git push origin refs/tags/v1.0');
    blocked('git push --tags');
    blocked('git push --force origin claude/x');
    blocked('git push --forc origin claude/x');
    blocked('git push -uf origin claude/x');
    blocked('git push --force-with-lease origin claude/x');
    blocked('git push --mirror origin');
    blocked('git push origin +claude/x');
    blocked('git push origin :claude/x');
    blocked('git push --delete origin claude/x');
    blocked('git push origin "$BRANCH"');
    blocked('git push origin claude/x{,:main}');
  });
});

describe('dangerous gh and git commands', () => {
  for (const c of [
    'gh release create v1',
    'gh pr merge 3',
    'gh pr merge 3 --squash --auto',
    'gh api -X PUT repos/o/r/pulls/3/merge',
    'gh api -X PATCH repos/o/r -f private=true',
    'gh secret set X',
    'gh api repos/o/r/rulesets',
    'gh ruleset list',
    'gh pr review 3 --approve',
    'gh pr review 3 -a',
    'gh api repos/o/r/pulls/3/reviews -f event=APPROVE',
    'gh api -X PATCH repos/o/r/issues/comments/5',
    'gh api -X DELETE repos/o/r/pulls/comments/5',
    'gh api -X POST repos/other/repo/issues -f title=x',
    'gh api -X POST repos/o/r/git/refs -f ref=refs/tags/v1',
    'gh api repos/{owner}/{repo}/issues -f title=x',
    'gh api graphql -f query="mutation { x }"',
    'gh auth token',
    'gh auth status --show-token',
    'git credential fill',
    'gh repo edit --visibility private',
    'gh workflow run ci.yml',
    'gh alias set m "pr merge"',
    'gh co 3',
    'git p origin main',
    'git -c alias.p=push p origin main',
    'git -c core.sshCommand=x fetch',
    'git config alias.p push',
    'git config push.default matching',
    'git rebase -x "make test" main',
    'git submodule foreach "make"',
    'gh api repos/o/r/issues/3/comments -F body=@/home/user/.ssh/id_rsa',
    'gh api repos/o/r/issues/3/comments -F body=@.env',
    'gh issue comment 3 --body-file ~/.config/gh/hosts.yml',
    'GH_TOKEN=x gh api repos/o/r/issues -f title=t',
    'GIT_SSH_COMMAND="gh pr merge 1" git fetch',
  ]) {
    it(`blocks ${c}`, () => blocked(c));
  }
  it('names the merge rule', () => {
    assert.match(blocked('gh pr merge 3'), /orchestrator enqueues/);
    assert.match(blocked('gh api -X PUT repos/o/r/pulls/3/merge'), /orchestrator enqueues/);
  });
  it('blocks writes when the repository cannot be read', () => {
    blocked('gh api repos/o/r/issues -f title=t', makeDeps({ repo: () => { throw new Error('no origin'); } }));
  });
});

describe('shell evasion (fail closed)', () => {
  for (const c of [
    'echo `git push origin main`',
    '$(echo git) push origin main',
    'env A=1 git push origin main',
    'git -C /x push origin main',
    'bash -c "git push origin main"',
    'sh -c "gh pr merge 1"',
    'eval "gh pr merge 1"',
    'echo main | xargs git push origin',
    'echo "gh pr merge 1" | xargs -I{} sh -c {}',
    'FOO=1 timeout 30 git push origin main',
    'cd server && git push origin main',
    'true\ngit push origin main',
    'git status && $(echo gh) pr merge 1',
    'X=g; Y=h; $X$Y pr merge 1',
    '(git push origin main)',
    '{ git push origin main; }',
    'f() { gh pr merge 1; }; f',
    'node -e "require(\'child_process\').execSync(\'gh pr merge 1\')"',
    'python3 -c "import os; os.system(\'gh pr merge 1\')"',
    'find . -name x -exec gh pr merge 1 \\;',
    'git commit -m "$(cat msg.txt)"',
    'diff <(git show a:x) y',
    'g\\h pr merge 1',
    'gh pr $X 1',
  ]) {
    it(`blocks ${JSON.stringify(c)}`, () => blocked(c));
  }
});

describe('reading issue and PR text', () => {
  for (const c of [
    'gh issue view 3',
    'gh issue list',
    'gh pr view 3',
    'gh pr list',
    'gh pr status',
    'gh search issues foo',
    'gh api repos/o/r/issues',
    'gh api repos/o/r/issues/3',
    'gh api repos/o/r/issues/3/comments',
    'gh api repos/o/r/issues/comments/5',
    'gh api repos/o/r/pulls',
    'gh api repos/o/r/pulls/3',
    'gh api repos/o/r/pulls/3/comments',
    'gh api repos/o/r/pulls/3/reviews',
    'gh api /repos/o/r/pulls/3',
    'gh api https://api.github.com/repos/o/r/issues/3',
    'gh api -X GET repos/o/r/issues -f state=all',
    'gh api "repos/{owner}/{repo}/issues/3/comments"',
    'gh api search/issues?q=x',
    'gh api repos/o/r/issue%73/3',
    'curl https://api.github.com/repos/o/r/issues',
    'wget -qO- https://github.com/o/r/pull/3.patch',
  ]) {
    it(`blocks ${c}`, () => blocked(c));
  }
  it('points to gh-read', () => assert.match(blocked('gh issue view 3'), /gh-read/));
});

describe('Edit and Write on rule files', () => {
  /** @param {string} tool @param {object} input */
  const call = (tool, input, deps = makeDeps()) => decide({ tool_name: tool, tool_input: input }, deps);
  for (const p of [
    '/repo/CLAUDE.md',
    'CLAUDE.md',
    '/repo/apps/x/CLAUDE.md',
    '/repo/LEITLINIE.md',
    '/repo/.github/workflows/ci.yml',
    '/repo/src-tauri/tauri.conf.json',
    '/repo/packages/a/LICENSE.txt',
    '/repo/src/../CLAUDE.md',
    '/repo/..x/CLAUDE.md',
  ]) {
    it(`blocks Edit of ${p}`, () => assert.equal(call('Edit', { file_path: p }).allow, false));
  }
  for (const p of ['/repo/src/a.ts', '/repo/docs/adr/0040-x.md', '/elsewhere/CLAUDE.md', '/tmp/body.md']) {
    it(`allows Write of ${p}`, () => assert.equal(call('Write', { file_path: p, content: 'x' }).allow, true));
  }
  it('covers MultiEdit and NotebookEdit', () => {
    assert.equal(call('MultiEdit', { file_path: '/repo/.claude/settings.json', edits: [] }).allow, false);
    assert.equal(call('NotebookEdit', { notebook_path: '/repo/.mcp.json' }).allow, false);
  });
  it('blocks a missing path', () => assert.equal(call('Write', {}).allow, false));
});

describe('rule paths', () => {
  for (const p of [
    'CLAUDE.md', 'apps/x/CLAUDE.md', 'LEITLINIE.md', '.claude/settings.json', '.github/CODEOWNERS',
    'LICENSE', 'LICENCE', 'packages/a/LICENSE-MIT', 'NOTICE', 'NOTICE.md', 'CODEOWNERS', 'docs/CODEOWNERS',
    'app.json', 'app.config.ts', 'eas.json', 'src-tauri/tauri.conf.json', '.mcp.json', './CLAUDE.md',
    // R5: any depth, any case
    'apps/x/app.json', 'apps/x/.claude/settings.json', 'apps/x/.github/x.yml', 'apps/x/.mcp.json', 'apps/x/eas.json',
    'apps/x/app.config.js', 'apps/x/LEITLINIE.md', 'apps/x/NOTICE', 'apps/x/CODEOWNERS', 'claude.md', 'License.txt',
    '.GitHub/workflows/ci.yml', 'src/license.ts',
  ]) {
    it(`is a rule path: ${p}`, () => assert.equal(isRulePath(p), true));
  }
  for (const p of ['src/a.ts', 'docs/adr/0040-x.md', 'docs/LEITLINIE-notes.md', 'src/LicenseCheck.ts', 'src/NoticeBanner.tsx', 'claude.md.bak']) {
    it(`is no rule path: ${p}`, () => assert.equal(isRulePath(p), false));
  }
});

describe('web and MCP', () => {
  it('blocks WebFetch and WebSearch', () => {
    assert.equal(decide({ tool_name: 'WebFetch', tool_input: { url: 'https://x' } }, makeDeps()).allow, false);
    assert.equal(decide({ tool_name: 'WebSearch', tool_input: { query: 'x' } }, makeDeps()).allow, false);
  });
  /** @param {string} name @param {object} [input] */
  const mcp = (name, input = {}) => decide({ tool_name: `mcp__github__${name}`, tool_input: input }, makeDeps());
  it('blocks merges, file writes, comment edits and text reads', () => {
    for (const n of [
      'merge_pull_request', 'push_files', 'create_or_update_file', 'update_issue_comment', 'create_release',
      'issue_read', 'get_issue', 'list_issues', 'get_issue_comments', 'pull_request_read', 'list_pull_requests',
      'search_issues', 'get_pull_request_reviews', 'list_commits',
    ]) {
      assert.equal(mcp(n).allow, false, n);
    }
    assert.equal(mcp('create_pull_request_review', { event: 'APPROVE' }).allow, false);
  });
  it('allows only get_file_contents on origin; PR diffs and files go through gh-read diff (author rule)', () => {
    const origin = { owner: 'o', repo: 'r' };
    assert.equal(mcp('get_file_contents', { ...origin, path: 'src/a.ts' }).allow, true);
    for (const ref of ['main', 'claude/x', 'refs/heads/main', 'release-1.2']) {
      assert.equal(mcp('get_file_contents', { ...origin, path: 'a', ref }).allow, true, ref);
    }
    for (const n of ['get_pull_request_files', 'get_pull_request_diff', 'get_pull_request_status']) {
      assert.equal(mcp(n, { ...origin, pullNumber: 99 }).allow, false, n);
    }
    for (const method of ['get_diff', 'get_files', 'get_status', 'get', 'get_comments', '']) {
      assert.equal(mcp('pull_request_read', { ...origin, method, pullNumber: 99 }).allow, false, method);
    }
  });
  it('denies get_file_contents at a pull request ref', () => {
    const origin = { owner: 'o', repo: 'r', path: 'README.md' };
    for (const input of [
      { ref: 'refs/pull/99/head' }, { ref: 'pull/99/head' }, { ref: 'REFS/PULL/99/merge' }, { sha: 'refs/pull/99/head' }, { ref: 5 },
      { branch: 'refs/pull/99/head' }, { branch: 'main' }, { sha: 'a'.repeat(40) }, { ref: 'a'.repeat(40) }, { ref: 'abc1234' },
      { ref: 'refs/tags/v1' }, { ref: 'main..x' }, { ref: '-x' }, { ref: '' }, { extra: 1 },
    ]) {
      assert.equal(mcp('get_file_contents', { ...origin, ...input }).allow, false, JSON.stringify(input));
    }
  });
  it('denies MCP renames of issues and PRs (allowlist)', () => {
    assert.equal(mcp('update_issue', { owner: 'o', repo: 'r', issue_number: 1, title: 'x' }).allow, false);
    assert.equal(mcp('issue_write', { method: 'update', owner: 'o', repo: 'r', issue_number: 1, title: 'x' }).allow, false);
    assert.equal(mcp('update_pull_request', { owner: 'o', repo: 'r', pullNumber: 1, title: 'x' }).allow, false);
  });
  it('denies every GitHub MCP write and points to gh-write.mjs', () => {
    const origin = { owner: 'o', repo: 'r' };
    const writes = [
      ['create_pull_request', {}], ['add_issue_comment', { body: 'x' }], ['create_issue', { title: 't' }],
      ['update_issue', { issue_number: 3, state: 'closed' }], ['issue_write', { method: 'update', issue_number: 3, state: 'closed' }],
      ['issue_write', { method: 'create', title: 't', labels: ['on-hold'] }], ['update_pull_request', { pullNumber: 3, state: 'closed' }],
      ['add_labels', { issue_number: 3, labels: ['bug'] }], ['remove_issue_label', { issue_number: 3, label: 'bug' }],
      ['create_branch', { branch: 'x' }], ['label_write', { method: 'create', name: 'x' }], ['sub_issue_write', { method: 'add' }],
      ['update_pull_request_branch', { pullNumber: 3 }], ['create_milestone', { title: 'v1' }],
    ];
    for (const [n, input] of writes) {
      const v = mcp(n, { ...origin, ...input });
      assert.equal(v.allow, false, n);
      assert.equal(v.allow ? '' : v.reason, 'GitHub MCP writes are not allowed; use bin/gh-write.mjs.', n);
    }
  });
  it('closes issues neither via update_issue nor via issue_write method update', () => {
    assert.equal(mcp('update_issue', { owner: 'o', repo: 'r', issue_number: 3, state: 'closed' }).allow, false);
    assert.equal(mcp('issue_write', { method: 'update', owner: 'o', repo: 'r', issue_number: 3, state: 'closed', state_reason: 'completed' }).allow, false);
  });
});

describe('activation', () => {
  const inactive = makeDeps({ env: {} });
  it('allows everything when inactive', () => {
    for (const c of ['git push origin main', 'gh pr merge 3', 'gh issue view 3', 'echo GUARD_SELFTEST', 'bash -c "git push origin main"']) {
      allowed(c, inactive);
    }
    assert.equal(decide({ tool_name: 'WebFetch', tool_input: {} }, inactive).allow, true);
    assert.equal(decide({ tool_name: 'Edit', tool_input: { file_path: '/repo/CLAUDE.md' } }, inactive).allow, true);
    assert.equal(decide({ tool_name: 'mcp__github__merge_pull_request', tool_input: {} }, inactive).allow, true);
  });
  it('HARNESS_AUTONOMOUS=1 activates the guard; CLAUDE_CODE_REMOTE alone does not (R1)', () => {
    blocked('git push origin main', makeDeps({ env: { HARNESS_AUTONOMOUS: '1' } }));
    allowed('git push origin main', makeDeps({ env: { CLAUDE_CODE_REMOTE: 'true' } }));
  });
  it('GUARD_SELFTEST is blocked with "guard active"', () => {
    assert.deepEqual(bash('echo GUARD_SELFTEST'), { allow: false, reason: 'guard active' });
  });
});

describe('hook process', () => {
  const hook = fileURLToPath(new URL('./guard.mjs', import.meta.url));
  /** @param {string} stdin @param {Record<string, string>} env */
  const run = (stdin, env) =>
    spawnSync(process.execPath, [hook], {
      input: stdin,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', CLAUDE_PROJECT_DIR: '/nonexistent', ...env },
    });
  const call = (/** @type {string} */ command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
  it('exits 0 for harmless calls and 2 with the reason for blocked ones', () => {
    assert.equal(run(call('ls'), ACTIVE).status, 0);
    const res = run(call('echo GUARD_SELFTEST'), ACTIVE);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /guard active/);
  });
  it('fails closed on unreadable input when active', () => {
    assert.equal(run('not json', ACTIVE).status, 2);
    assert.equal(run('not json', {}).status, 0);
    assert.equal(run('not json', { CLAUDE_CODE_REMOTE: 'true' }).status, 0);
  });
  it('allows everything when inactive', () => {
    assert.equal(run(call('git push origin main'), {}).status, 0);
  });
});

describe('fix round 1', () => {
  /** @param {string} tool @param {object} input */
  const call = (tool, input) => decide({ tool_name: tool, tool_input: input }, makeDeps());

  it('R2: blocks edits of issue and PR bodies, allows creating with a body', () => {
    blocked('gh api -X PATCH repos/o/r/issues/3 -f body=x');
    blocked('gh api -X PATCH repos/o/r/pulls/3 -F body=@/tmp/b.md');
    blocked('gh api -X PATCH repos/o/r/issues/3 --input /tmp/b.json');
    blocked('gh issue edit 3 --body x');
    blocked('gh pr edit 3 --body-file /tmp/b.md');
    blocked('gh issue edit 3 -b x');
    assert.equal(call('mcp__github__update_issue', { issue_number: 3, body: 'x' }).allow, false);
    allowed('gh api repos/o/r/issues -f title=t -f body=b');
    allowed('gh api repos/o/r/pulls -f head=claude/x -f base=main -f title=t -f body=b');
  });

  it('R3: blocks piping into shells and interpreters, shell scripts, source and base64 -d', () => {
    for (const c of [
      'printf "x" | sh', 'echo x | bash', 'cat a | zsh', 'cat a.js | node', 'cat a.py | python3', 'cat a | perl',
      'cat a | ruby', 'node - < a.js', 'python3 < a.py', 'sh script.sh', 'bash ./x.sh', 'bash', 'source x.sh', '. ./x.sh',
      'echo eA== | base64 -d', 'cat x | base64 --decode > y',
    ]) {
      blocked(c);
    }
    allowed('node scripts/check-size.mjs');
    blocked('cat data.json | node scripts/x.mjs'); // A3: only filters after |
    allowed('python3 tools/x.py');
  });

  it('R4: blocks shell writes to rule paths and .git/', () => {
    for (const c of [
      'echo x > CLAUDE.md', 'echo x >> apps/a/CLAUDE.md', 'cat x > .github/workflows/ci.yml', 'echo x >.git/hooks/pre-push',
      'rm CLAUDE.md', 'rm -rf .github', 'mv a.md CLAUDE.md', 'mv CLAUDE.md a.md', 'cp /tmp/x.md CLAUDE.md', 'cp /tmp/CLAUDE.md .',
      'cp -t .claude a.json', 'tee LEITLINIE.md', 'chmod +x .git/hooks/x', 'ln -sf /tmp/e .mcp.json', 'sed -i s/a/b/ CLAUDE.md',
      'truncate -s 0 CODEOWNERS', 'rm -rf *', 'rm .git*', 'git checkout main -- CLAUDE.md', 'git restore --source main .github/x.yml',
      'git rm LICENSE', 'echo x > ~/.bashrc', 'echo x > $F', 'cd apps && echo x > CLAUDE.md',
    ]) {
      blocked(c);
    }
    for (const c of [
      'echo x > out.txt', 'npm test 2>&1 >/dev/null', 'cp CLAUDE.md /tmp/x.md', 'rm -rf dist', 'sed s/a/b/ CLAUDE.md',
      'git restore src/a.ts',
    ]) {
      allowed(c);
    }
  });

  it('R6: blocks Edit/Write of user configuration and .git', () => {
    for (const p of ['/home/u/.claude/settings.json', '/home/u/.gitconfig', '/home/u/.config/git/config', '/home/u/.config/gh/hosts.yml', '/home/u/.bashrc', '/home/u/.profile', '/home/u/.zshrc', '/repo/.git/config', '/repo/.git/hooks/pre-push',
      '/home/u/.config/other/x', // B5 (round 4): every dot-directory in home is protected now
    ]) {
      assert.equal(call('Write', { file_path: p }).allow, false, p);
    }
    for (const p of ['/home/u/notes.md', '/tmp/x.md']) {
      assert.equal(call('Write', { file_path: p }).allow, true, p);
    }
  });

  it('R7: the MCP check ignores case', () => {
    assert.equal(call('mcp__GitHub__merge_pull_request', {}).allow, false);
    assert.equal(call('MCP__github__merge_pull_request', {}).allow, false);
    assert.ok(new RegExp('^[Mm][Cc][Pp]__').test('MCP__GITHUB__x'));
  });

  it('non-GitHub MCP tools are switched off in autonomous runs', () => {
    const reason = 'MCP tools are switched off in autonomous runs; use bin/gh-read.mjs and bin/gh-write.mjs.';
    for (const name of ['mcp__claude-code-remote__create_trigger', 'mcp__claude-code-remote__send_later', 'mcp__Claude_Docs__batch', 'MCP__Claude_Docs__batch']) {
      const v = call(name, {});
      assert.equal(v.allow, false, name);
      assert.equal(v.reason, reason, name);
    }
    const inactive = makeDeps({ env: {} });
    assert.equal(decide({ tool_name: 'mcp__claude-code-remote__create_trigger', tool_input: {} }, inactive).allow, true);
  });

  it('C1: # and trailing / do not defeat merge and comment-edit blocks', () => {
    blocked("gh api -X PUT 'repos/o/r/pulls/3/merge#x'");
    blocked('gh api -X PUT repos/o/r/pulls/3/merge/');
    blocked("gh api -X PATCH 'repos/o/r/issues/comments/5#' -f body=x");
    blocked('gh api -X PUT repos/o/r/pulls/3/merge/x');
  });

  it('C2: short-flag clusters do not hide the method', () => {
    blocked('gh api -iXPATCH repos/o/r/issues/comments/5 -f body=x');
    blocked('gh api -iXDELETE repos/o/r/pulls/comments/5');
    blocked('gh api -iXGET repos/o/r/issues/3/comments');
    blocked('gh api -Z repos/o/r/commits');
    blocked('gh api --unknown repos/o/r/commits');
    blocked('gh api -i repos/o/r/commits');
    allowed("gh api repos/o/r/branches --jq '.[].name'"); // C1 (round 5): globs only quoted
    blocked('gh api repos/o/r/branches --jq .[].name');
  });

  it('C3: heredoc tricks do not hide commands', () => {
    blocked('((x = 1 << "1"))\ngh pr merge 1\n1');
    blocked("cat <<'EOF'\ngh pr merge 1\nEOF");
    blocked('[[ 1 << "1" ]]\ngh pr merge 1\n1');
    blocked("cat > /tmp/n.md <<'EOF'\nplain notes\nEOF"); // F5: no heredocs at all
  });

  it('I4: GET is an allowlist', () => {
    for (const c of [
      'gh api repositories/123/issues/3/comments', 'gh api repos/o/r/commits/abc/pulls', 'gh api repos/o/r/events',
      'gh api user/issues', 'gh api issues', 'gh api repos/o/r/pulls/3/commits', 'gh api notifications', 'gh api repos/o/r/labels/x/y',
      'gh api repos/o/r/actions/runs/1/jobs', 'gh api repos/o/r/actions/jobs/1/logs',
    ]) {
      blocked(c);
    }
    for (const c of [
      'gh api repos/o/r',
      'gh api repos/o/r/milestones', 'gh api repos/o/r/milestones/2', 'gh api repos/o/r/labels', 'gh api repos/o/r/contents/src/a.ts',
      'gh api repos/o/r/branches', 'gh api repos/o/r/branches/main',
      'gh api repos/o/r/git/refs/heads/main', 'gh api repos/o/r/git/ref/heads/main', 'gh api user --jq .login',
      'gh api "repos/{owner}/{repo}/milestones/3"', // B1: braces only inside quotes
    ]) {
      allowed(c);
    }
  });

  it('I5: git config execution gaps are closed', () => {
    for (const c of [
      'git -c diff.external=x diff', 'git -c trailer.x.cmd=y commit', 'git -c core.editor=vim commit', 'git grep -Ovim x',
      'git grep --open-files-in-pager=vim x', 'git clone -c core.fsmonitor=x https://x/y', 'git clone --config=core.fsmonitor=x u',
      'git config diff.external x', 'git config --global trailer.x.cmd y', 'git config --edit',
    ]) {
      blocked(c);
    }
    for (const c of [
      'git -c user.name=bot -c user.email=b@x commit -m x',
    ]) {
      allowed(c);
    }
  });

  it('I6: flag spellings and review events', () => {
    for (const c of [
      'gh pr review 3 --approve=true', 'gh auth status --show-token=true', 'gh auth status -th github.com', 'gh config get oauth_token',
      'gh api repos/o/r/pulls/3/reviews/9/events -F event=@/tmp/e.txt', 'gh api repos/o/r/pulls/3/reviews -f event=approve',
      'gh api repos/o/r/pulls/3/reviews -f event=APPROVE_X',
    ]) {
      blocked(c);
    }
    blocked('gh api repos/o/r/pulls/3/reviews -f event=COMMENT -f body=ok'); // F3: no reviews at all
    blocked('gh api repos/o/r/pulls/3/reviews/9/events -f event=REQUEST_CHANGES');
    allowed('gh config list');
  });
});

describe('fix round 2 (canonical form only)', () => {
  /** @param {string} tool @param {object} input */
  const call = (tool, input) => decide({ tool_name: tool, tool_input: input }, makeDeps());
  /** @param {string[]} list */
  const allBlocked = (list) => list.forEach((c) => blocked(c));

  describe('R2 probes: non-canonical fields and POST body edits', () => [
    'gh api -X PATCH repos/o/r/issues/3 -f=body=x',
    'gh api -X PATCH repos/o/r/issues/3 -F=body=@/tmp/b',
    'gh api repos/o/r/issues/3 -f body=x',
  ].forEach((c) => it(`blocks ${JSON.stringify(c)}`, () => blocked(c))));

  describe('R3 probes: shells on stdin, /dev/fd, /proc, base64 abbreviations', () => [
    'cat x | bash -c bash',
    'cat x | sh -c sh',
    'cat x | bash -c "$(cat)"',
    'cat a.js | node /dev/fd/0',
    'python3 /proc/self/fd/0',
    'echo … | base64 --deco | sh',
  ].forEach((c) => it(`blocks ${JSON.stringify(c)}`, () => blocked(c))));

  describe('C2 probes: -X=… and clusters', () => [
    'gh api -X=GET repos/o/r/issues/3/comments',
    'gh api -iX=GET repos/o/r/pulls/3',
  ].forEach((c) => it(`blocks ${JSON.stringify(c)}`, () => blocked(c))));

  describe('I5 probes: abbreviated dangerous git options', () => [
    'git grep --open=x foo',
    'git rebase --exe=x',
    'git fetch --upload=x',
    'git --exec-path=/tmp/e push origin claude/x',
    'git clone --template=/tmp/t URL',
  ].forEach((c) => it(`blocks ${JSON.stringify(c)}`, () => blocked(c))));

  it('I6 probe: -f=event=APPROVE', () => blocked('gh api repos/o/r/pulls/3/reviews -f=event=APPROVE'));

  describe('new probes: arithmetic and $[…]', () => [
    '(( x == "(" )); echo x > CLAUDE.md',
    '(( 1 == "(" )) ; rm -rf .github',
    '(( x == "(" )); source evil.sh',
    'echo $[1<<"1"]\nsource evil.sh\n1]',
  ].forEach((c) => it(`blocks ${JSON.stringify(c)}`, () => blocked(c))));

  describe('F5/F7 probes: exported variables, project root, ~user, pathspec-from-file', () => [
    'export GIT_CONFIG_COUNT=1 …; git log',
    'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=x; git log',
    'cp -rT /tmp/evil .',
    'rm -rf /repo',
    'echo x >> ~u/.bashrc',
    'git checkout --pathspec-from-file=l.txt',
  ].forEach((c) => it(`blocks ${JSON.stringify(c)}`, () => blocked(c))));

  it('F1: only canonical gh api tokens', () => {
    allBlocked([
      'gh api --paginate repos/o/r/labels', 'gh api --input /tmp/x.json -X POST repos/o/r/issues', 'gh api -X get repos/o/r/labels',
      'gh api -X TRACE repos/o/r/labels', 'gh api -H "Authorization: token x" repos/o/r/labels', 'gh api repos/o/r/issues -f Title=t',
      'gh api --hostname x repos/o/r/labels', 'gh api repos/o/r/labels repos/o/r/milestones', 'gh api user',
    ]);
    allowed('gh api -H "Accept: application/vnd.github.raw" repos/o/r/contents/a.ts');
    allowed('gh api --method POST repos/o/r/issues --raw-field title=t --field milestone=2');
    allowed("gh api repos/o/r/labels -q '.[].name'"); // C1 (round 5): globs only quoted
    blocked('gh api repos/o/r/labels -q .[].name');
  });

  describe('F2/F3: comment, review and body writes', () => [
    'gh api -X POST repos/o/r/issues/comments/5 -f body=x', 'gh api -X POST repos/o/r/pulls/3/reviews/9 -f body=x',
    'gh api repos/o/r/pulls/3/reviews -f body=x', 'gh api -X PUT repos/o/r/pulls/3 -f body=x', 'gh pr review 3 --comment -b x',
    'gh api -X PUT repos/o/r/ccr/auto_merge', 'gh api repos/o/r/pulls/3/auto_merge -f x=y',
  ].forEach((c) => it(`blocks ${JSON.stringify(c)}`, () => blocked(c))));

  describe('F4: text-bearing GETs are gone', () => [
    'gh api repos/o/r/commits', 'gh api repos/o/r/commits/abc', 'gh api repos/o/r/git/commits/abc', 'gh api repos/o/r/compare/a...b',
    'gh api repos/o/r/actions/runs', 'gh api repos/o/r/pulls/3/commits', 'gh api user --jq .',
  ].forEach((c) => it(`blocks ${JSON.stringify(c)}`, () => blocked(c))));

  describe('F5: other shell forms', () => [
    'let x=1', 'echo $((1+2))', 'cat <<<x', 'cat <<-EOF', 'declare -x GH_TOKEN=x', 'env GIT_EDITOR=true git commit',
    'HARNESS_AUTONOMOUS=0 npm test', 'export CLAUDE_CODE_REMOTE', 'X=1; GIT_DIR=/x', 'echo x | sh', '/proc/self/exe -c x',
    'echo eA== | base64 -di',
  ].forEach((c) => it(`blocks ${JSON.stringify(c)}`, () => blocked(c))));

  describe('F6: git option prefixes and tools', () => [
    'git log --ext-diff', 'git difftool', 'git mergetool', 'git clone --temp=/x u', 'git push --rece=x origin claude/x',
    'git log --exec=x',
  ].forEach((c) => it(`blocks ${JSON.stringify(c)}`, () => blocked(c))));

  it('F7: more write commands and root targets', () => {
    allBlocked([
      'rm -rf .', 'rm -rf ./', 'rm -rf /', 'mv /tmp/x .', 'cp -r /tmp/evil/. ./', 'install /tmp/x CLAUDE.md', 'dd if=/tmp/x of=CLAUDE.md',
      'rsync -a /tmp/evil/ .github/', 'tar -xzf a.tgz', 'tar xzf a.tgz', 'tar -xf a.tar -C apps', 'unzip a.zip', 'unzip a.zip -d src',
      'patch -p1 < x.diff', 'git apply x.diff', 'git am x.mbox', 'echo x > ~/.BASHRC', 'git restore --pathspec-from=l.txt',
      'git checkout --pathsp=l.txt',
    ]);
    for (const c of [
      'cp src/a.ts src/b.ts',
    ]) {
      allowed(c);
    }
  });

  it('F8: a glob that could hit a rule file names the fix', () => {
    assert.match(blocked('rm -rf dist/*'), /name the paths explicitly/i);
  });

  it('MCP reviews are blocked', () => {
    assert.equal(call('mcp__github__create_pull_request_review', { event: 'COMMENT' }).allow, false);
  });

  it('legitimate use stays allowed', () => {
    for (const c of [
      'git commit -F /tmp/msg',
      'gh api repos/o/r/issues -f title=t -f body=b',
      'gh api repos/o/r/issues/3/comments -f body=b',
      "gh api repos/o/r/issues/3/labels -f 'labels[]=bug'",
      'npm test',
      'node --test',
      'node .claude/harness/bin/gh-read.mjs comments 3',
      './scripts/check.sh',
      ]) {
      allowed(c);
    }
    allowed('git push -u origin HEAD', makeDeps({ currentBranch: () => 'claude/x' }));
  });
});

describe('fix round 3 (Bash allowlist)', () => {
  it('commands that earlier rounds allowed are denied now (A2/A3)', () => {
    for (const c of ['GIT_EDITOR=true git rebase --continue', 'git -c core.editor=true rebase --continue', 'git diff --name-only | xargs wc -l',
      'curl -fsSL https://registry.npmjs.org/x', 'ls -la && echo $(date)', 'git checkout claude/x', 'tar -xzf a.tgz -C /tmp/x', 'node /x/bin/gh-read.mjs comments 3',
      'base64 -d in.txt', 'bash -c "npm test"', 'rm -f build/*.o', 'tee /tmp/log.txt', 'git config user.email a@b', 'git config --list',
      'git clone https://github.com/o/r', 'git grep -n foo', 'tar -czf /tmp/a.tgz src', 'unzip -l a.zip', 'git apply --check x.diff',
      'patch --dry-run -p1 -i x.diff', 'dd if=/dev/zero of=/tmp/x bs=1 count=1', 'install -m 755 build/x /tmp/bin/x']) {
      blocked(c);
    }
  });
  it('a script under .claude/harness/bin of the project is allowed', () => {
    allowed('node /repo/.claude/harness/bin/gh-read.mjs comments 3');
  });

  const probes = [
    'x=GIT_CONFIG_COUNT; export $x=1; set -a; printf -v GIT_CONFIG_KEY_0 diff.external; git diff',
    'env -i GIT_DIR=/x ./s.sh', 'nice -n1 env GIT_DIR=/x npm test', 'sudo -E GIT_DIR=/x npm test',
    "printf 'x' | nice -n1 bash", 'cat x | rbash', 'cat x | xargs -0 bash -c', 'cat x | time -p bash',
    'cat x | python3 /dev/./stdin', 'node /dev//fd/0', 'l\\et x=1',
    'echo x > ~+/CLAUDE.md', 'rm -rf ~+/.github', 'rm -r CLAUDE.md', 'rm -f CLAUDE.md', 'rm -r /repo',
    'cp -r /tmp/evil/CLAUDE.md apps/', 'rsync -r /tmp/evil/CLAUDE.md apps/',
    'cp -t. /tmp/evil/CLAUDE.md', 'cp -rt . /tmp/evil/.github', 'cp -r --target-dir=. /tmp/evil/.github', 'mv --t=. /tmp/evil/CLAUDE.md',
    'git apply --stat --apply x.diff', 'tar --ext -f a.tar', 'tar -C src -C .. -xf a.tar', 'unzip -: a.zip -d /tmp/x',
    'cat /tmp/x [[ > CLAUDE.md', 'echo [[ >> .github/workflows/ci.yml',
    'HOME=/tmp/h git push -u origin HEAD', "bash -c 'g$1it push origin main' _ ''", "python3 -c 'import os'",
    'git --git-dir=/tmp/evil/.git push -u origin HEAD', 'cd apps && echo x > ../CLAUDE.md', 'cd src; rm -rf ../.github',
    'git config --file=CLAUDE.md user.name x', 'git diff --output=CLAUDE.md', 'git archive -o CLAUDE.md HEAD', 'git checkout HEAD~1 .',
    'git rm -r .', 'find . -name CLAUDE.md -delete', 'rm -rf ~',
    'cat x | sed e', "cat x | awk '{system($0)}'", "[[ 1 -eq 'a[$(touch X)]' ]]", 'declare -i x=1',
  ];
  for (const c of probes) it(`denies ${JSON.stringify(c)}`, () => blocked(c));

  const legit = [
    'git status', 'git diff', 'git add -A', 'git commit -F /tmp/msg', 'git push -u origin HEAD',
    'git fetch origin && git merge origin/main --no-edit', 'git checkout -b claude/12-foo',
    'npm ci && npm test', 'pnpm test', 'go test ./...', 'node --test', 'node .claude/harness/bin/gh-read.mjs comments 3',
    `node /repo/.claude/harness/bin/enqueue.mjs 3 ${SHA}`, './scripts/check.sh', 'ls -la src', 'grep -rn foo src | head -20',
    'cat package.json | jq .scripts', 'mkdir -p src/new && touch src/new/a.ts', 'rm -rf dist', 'cp src/a.ts src/b.ts',
    'echo hi > /tmp/out.txt', 'npm test 2>&1 | tail -50', 'cd server && go vet ./...',
    'gh api repos/o/r/issues -f title=t -f body=b', 'gh api repos/o/r/issues/3/comments -f body=b',
  ];
  for (const c of legit) it(`allows ${JSON.stringify(c)}`, () => allowed(c, makeDeps({ currentBranch: () => 'claude/x' })));

  it('denies programs that are not on the allowlist with that reason', () => {
    assert.match(blocked('curl https://example.com'), /not on the harness command allowlist/);
    assert.match(blocked('awk 1 x'), /not on the harness command allowlist/);
  });
  it('more syntax denials', () => {
    for (const c of ['echo $X', 'echo ${HOME:-x}', 'ls &', '(ls)', 'echo ~root', 'ls < x', 'ls &> /tmp/x', 'ls 1>&2', 'for x in a; do ls; done', 'f() { ls; }', 'cd -', 'rm -rf dist/*', 'rm .{github,x}']) {
      blocked(c);
    }
  });
  it('more allowed forms', () => {
    for (const c of ['echo $? $HOME', 'ls > /dev/null 2>/dev/null', 'sed -n 1,5p a.txt', "sed 's/a/b/g' a.txt", 'git log --oneline | head -5', 'cd ~ && ls', 'python3 -m pytest', 'npm run lint', 'npx prettier --check src', 'git stash push -m wip', 'git branch -d claude/old', 'git switch main', 'git restore src/a.ts', 'chmod +x scripts/x.sh']) {
      allowed(c);
    }
  });
});

describe('fix round 4 (raw-text checks, option allowlists)', () => {
  const probes = [
    'echo \\\nrm -rf .github',
    'echo \\\\\nrm -rf .github',
    'true # \\\nrm -rf .github',
    'true # \\\\\nrm -rf .github',
    `test -v 'a[$'"(touch PWNED)]"`,
    'find . -name CLAUDE.md {-delete,-print}',
    'sed s/a/b/ {-i,-n} CLAUDE.md',
    'rg {--pre=sh,x} .',
    'npx {-c,touch} X',
    'chmod {4755,644} x',
    'sort -uo CLAUDE.md x',
    'tree -ao CLAUDE.md',
    'node --test --test-reporter=tap --test-reporter-destination=CLAUDE.md',
    'node --redirect-warnings=.github/x --test',
    'tsc --outFile CLAUDE.md',
    'tsc --outDir .github',
    'eslint -o CLAUDE.md src',
    'go build -o CLAUDE.md ./cmd',
    'go test -coverprofile=.github/workflows/ci.yml ./...',
    'go vet -vettool=/tmp/evil ./...',
    'mkdocs build -d .github',
    'mkdocs gh-deploy --remote-branch main --force',
    'python3 -m mkdocs gh-deploy --force',
    'python3 -m pytest --basetemp=.github',
    'python3 -m pytest --junitxml=CLAUDE.md',
    'npm install --prefix .claude lodash',
    'git diff {--output=CLAUDE.md,HEAD}',
    'git log {--output=.github/x,-1}',
    "git rm -r -- ':!nothing'",
    "git restore -s HEAD~5 -- ':(icase)claude.md'",
    "git restore -s X -- ':/'",
    "git rm ':(top)CLAUDE.md'",
    'prettier --write docs',
    'echo x > $HOME/.bash_profile',
    'echo x > ~/.ssh/authorized_keys',
    'file -C -m CLAUDE',
  ];
  for (const c of probes) it(`denies ${JSON.stringify(c)}`, () => blocked(c));

  const legit = [
    'node --test', 'node --test --test-name-pattern=foo', 'npx tsc --noEmit', 'tsc --noEmit -p tsconfig.json', 'npx eslint src',
    'npx prettier --check .', 'go test ./...', 'go vet ./...', 'mkdocs build --strict', 'python3 -m pytest -q',
    'git commit -m "fix: x"', 'grep -rn "a b" src', 'test -f package.json && npm test', '[ -d dist ] && rm -rf dist',
    'echo "done" > /tmp/x', 'git diff -- src/a.ts', 'git add src/a.ts',
  ];
  for (const c of legit) it(`allows ${JSON.stringify(c)}`, () => allowed(c));

  it('B1: more raw-text denials', () => {
    for (const c of ['echo a#b', 'ls }', 'echo "{a,b}"', "echo '{1..3}'", "sed -n '1,$p' a.txt", 'echo "$X"', "echo '$HOMEX'", 'echo "unterminated']) {
      blocked(c);
    }
    assert.match(blocked('gh api repos/{owner}/{repo}/pulls/3/files'), /brace/);
  });
  it('B1: quoted #, the allowed variables and quoted placeholders stay allowed', () => {
    for (const c of ['git commit -m "fix #12"', 'grep -rn "# TODO" src', 'echo $? $HOME ${HOME}', `node /repo/.claude/harness/bin/enqueue.mjs 3 ${SHA}`]) {
      allowed(c);
    }
  });
  it('B2: test and [ take only the listed operators', () => {
    for (const c of ['test -R x', 'test -o x', '[ a -a b ]', '[ -L x ]', 'test ! -f x', '[ -f x', 'test -f a b c']) blocked(c);
    for (const c of ['test -n x', '[ a = b ]', '[ 1 -lt 2 ]', 'test -e src', 'test x != y']) allowed(c);
  });
  it('B3: option allowlists for build tools', () => {
    for (const c of [
      'node --inspect x.mjs', 'node --test-name-pattern foo --test', 'tsc src/a.ts', 'tsc --declaration', 'eslint --fix src',
      'eslint --output-file=x src', 'eslint -f ./fmt.js src', 'eslint --format=/tmp/f.js src', 'eslint --rulesdir /tmp src',
      'prettier -w docs', 'prettier --log-level debug .', 'go test -o=x ./...', 'go test --exec=x ./...', 'go build -toolexec x ./...',
      'go test -test.coverprofile=x ./...', 'mkdocs serve', 'mkdocs new x', 'mkdocs build --site-dir x', 'mkdocs build -f x.yml',
      'python3 -m mkdocs build -d .github', 'python3 -m pytest -p evil', 'python3 -m pytest -qp evil', 'python3 -m pytest --rootdir=/tmp',
      'python3 -m pytest -c /tmp/x.ini', 'python3 -m pytest --cov-report=html:.github', 'python3 -m pytest -o cache_dir=.github',
      'npm test --prefix=/tmp', 'npm ci -g', 'npm install --glob x', 'pnpm install --dir .claude', 'yarn install --cache /tmp/c',
      'npm run lint --script-shell=/tmp/sh', 'npm test --userconfig=/tmp/rc', 'sort --output=x y', 'sort --outp=x y', 'sort -o=x y',
      'sort --compress-program=sh y', 'tree --output=x', 'file -mC x', 'file --compile x', 'rg --pre-glob=x foo',
      'npx --yes tsc --outDir x', 'npx tsc@5 --outDir x', 'npx typescript --outDir x', 'npx prettier@3 --write .', 'gofmt -cpuprofile=x a.go',
      'go build -ldflags=-extld=/tmp/evil ./...',
    ]) {
      blocked(c);
    }
    for (const c of [
      'node --test --test-only', 'node --test --experimental-test-coverage', 'node --no-warnings scripts/x.mjs --flag', 'node --test hooks/guard.test.mjs',
      'tsc --project tsconfig.json --pretty', 'tsc -b', 'npx eslint -f json src', 'prettier --list-different src', 'mkdocs build -s --clean',
      'python3 -m mkdocs build --strict', 'python3 -m pytest -q tests/test_a.py', 'python3 -m pytest -x -k "fast and not slow"',
      'npm run lint -- --fix', 'sort -u x', 'tree -a src', 'file src/a.ts', 'go build ./...',
    ]) {
      allowed(c);
    }
  });
  it('B4: pathspec magic is denied in git path positions', () => {
    for (const c of ["git add ':!x'", "git mv ':/a' b", "git diff -- ':!src'", "git log -- ':(glob)x'"]) blocked(c);
    allowed('git log --oneline -- src');
  });
  it('B5: dotfiles and dot-directories in home are protected', () => {
    for (const c of ['touch ~/.npmrc', 'cp x ~/.local/bin/x', 'rm -rf $HOME/.cache', 'mkdir ~/.config/x']) blocked(c);
    allowed('echo x > ~/notes.md');
    assert.equal(decide({ tool_name: 'Write', tool_input: { file_path: '/home/u/.ssh/config', content: 'x' } }, makeDeps()).allow, false);
  });
});

describe('fix round 5 (globs, go, package-manager tools)', () => {
  const probes = [
    // C1
    'touch ./-uoCLAUDE.md && sort *', 'touch ./-i && sed s/a/b/ *', 'touch ./--write && prettier --check *', 'rg x *', 'find *', 'tree *',
    'eslint *', 'ls src/*.ts',
    // C2
    'go test ./... -test.testlogfile=/repo/CLAUDE.md', 'go mod init -C .claude x', 'go test -test.gocoverdir=.github ./...',
    'go test -fuzzcachedir=.github ./...', 'go build -C .github ./...',
    // C3
    'yarn run tsc --outDir .github', 'yarn run prettier --write .', 'pnpm exec eslint -o CLAUDE.md src', 'npx ./node_modules/.bin/tsc --outDir .github',
    // C4
    'npm ls --logs-dir=.github/workflows', 'eslint --cache --cache-location .claude/x src', 'tree -R -H x -L 1 .github', 'sort -T .github x',
    'yarn install --modules-folder .claude',
  ];
  for (const c of probes) it(`denies ${JSON.stringify(c)}`, () => blocked(c));

  const legit = [
    '[ -d dist ] && rm -rf dist', 'grep -rn "a*b" src', "gh api repos/o/r/labels --jq '.[0].name'",
    'npm run lint', 'pnpm test', 'yarn test', 'pnpm exec tsc --noEmit',
  ];
  for (const c of legit) it(`allows ${JSON.stringify(c)}`, () => allowed(c));

  it('C1: more glob and dash-name denials', () => {
    for (const c of ['echo a?b', 'ls x]', 'cat "a"[', 'echo [[', 'touch ./-n', 'mkdir -p src/-x', 'echo x > ./-f', 'cp a.ts ./-i', 'mv a.ts src/--force', 'cp ./-x src/']) blocked(c);
    assert.match(blocked('rm -rf dist/*'), /name the paths explicitly/i);
    for (const c of ['test -f a', '[ a = b ]', "grep -n '[a-z]?' src/a.ts", 'touch src/a-b.ts']) allowed(c);
  });
  it('C2: go denials in every spelling', () => {
    for (const c of ['go test --C=x ./...', 'go test ./... -test.cpuprofile x', 'go test ./... --test.outputdir=x', 'go test -test.fuzzcachedir x ./...', 'go test ./... -args -test.memprofile=x']) blocked(c);
    allowed('go test -run TestX ./...');
  });
  it('C3: run/exec of tool binaries gets the tool checks; dlx and paths are denied', () => {
    for (const c of ['npm run tsc -- --outDir x', 'npm exec eslint -- -o x src', 'pnpm run prettier --write .', 'yarn exec tsc --outFile x', 'yarn tsc --outDir x',
      'pnpm prettier --write .', 'pnpm dlx cowsay', 'yarn dlx x', 'npx /tmp/evil', 'npx ../x', 'pnpm exec ./node_modules/.bin/tsc', 'npm exec node_modules/x', 'yarn publish', 'pnpm add x']) {
      blocked(c);
    }
    for (const c of ['yarn run lint', 'pnpm run build', 'npm run tsc -- --noEmit', 'yarn tsc --noEmit', 'npm exec prettier -- --check .']) allowed(c);
  });
  it('pnpm workspace filter: package names only, then the normal verb checks', () => {
    for (const c of ['pnpm --filter @nordbrise/home-core run db:generate', 'pnpm -F home-core test', 'pnpm --filter=@scope/pkg run build',
      'pnpm --filter "@scope/*" run test']) {
      allowed(c);
    }
    for (const c of ['pnpm --filter ./packages/x run build', 'pnpm --filter ../evil run x', 'pnpm --filter "{packages/x}" run x', 'pnpm --filter',
      'pnpm -F home-core dlx x', 'pnpm --filter x add y', 'pnpm --filter x exec node -e 1', 'pnpm --filter x prettier --write .',
      'pnpm --filter x --filter ./y run z', 'pnpm format:check', 'npm --filter x run y', 'yarn --filter app run lint']) {
      blocked(c);
    }
  });
  it('C4: more option gaps', () => {
    for (const c of ['pnpm install --modules-dir=x', 'pnpm install --virtual-store-dir x', 'pnpm install --store-dir x', 'npm ci --logs-dir x', 'eslint --cache-location=x src',
      'tree -aR', 'tree -H x', 'sort -uT x y', 'sort --temporary-directory=x y', 'sort --temp=x y']) {
      blocked(c);
    }
    for (const c of ['tree -L 2 src', 'sort -u x', 'eslint --cache src']) allowed(c);
  });
});

describe('post-cap fix (exec runs only build tools)', () => {
  const probes = [
    'pnpm exec rm -rf .git', 'pnpm exec sh -c "rm -rf .git"', 'pnpm exec git push --force', 'pnpm exec curl x', 'pnpm exec node -e 1',
    'pnpm exec go build -o x', 'pnpm exec rm -- -rf .git', 'yarn exec git push', 'yarn exec node -e 1', 'npm exec lint --call "rm -rf .git"',
    'npm exec lint -c x',
    // same hole through npx (npm exec under another name): only build tools
    'npx rm -rf .git', 'npx git push --force', 'npx @scope/tool x',
  ];
  for (const c of probes) it(`denies ${JSON.stringify(c)}`, () => blocked(c));
  for (const c of ['pnpm exec tsc --noEmit', 'npm exec tsc -- --noEmit', 'npx tsc --noEmit', 'npx eslint src']) {
    it(`allows ${JSON.stringify(c)}`, () => allowed(c));
  }
});

describe('enqueue.mjs argument shape', () => {
  const E = 'node .claude/harness/bin/enqueue.mjs';
  it('allows a positive integer and a 40-char lowercase hex SHA', () => {
    allowed(`${E} 12 ${SHA}`);
    allowed(`${E} 1 0123456789abcdef0123456789abcdef01234567`);
    allowed(`node /repo/.claude/harness/bin/enqueue.mjs 12 ${SHA}`);
  });
  for (const [name, args] of [
    ['a non-hex SHA', `12 ${'g'.repeat(40)}`],
    ['an uppercase SHA', `12 ${'A'.repeat(40)}`],
    ['a short SHA', '12 abc123'],
    ['a missing argument', '12'],
    ['no arguments', ''],
    ['an extra argument', `12 ${SHA} extra`],
    ['zero', `0 ${SHA}`],
    ['a leading zero', `012 ${SHA}`],
    ['a negative number', `-1 ${SHA}`],
    ['a non-number', `abc ${SHA}`],
    ['a swapped order', `${SHA} 12`],
  ]) {
    it(`denies ${name}`, () => { blocked(`${E} ${args}`); });
  }
  it('denies option tricks and path tricks that reach enqueue.mjs', () => {
    blocked(`${E} 12 ${SHA} --force`);
    blocked(`node .claude/harness/bin/./enqueue.mjs 12`);
    blocked(`node /repo/.claude/harness/bin/../bin/enqueue.mjs 12`);
    blocked(`node --no-warnings .claude/harness/bin/enqueue.mjs 12`);
  });
  it('keeps direct auto_merge calls denied', () => {
    blocked('gh api -X PUT repos/o/r/pulls/3/ccr/auto_merge -f merge_method=squash');
    blocked('gh api --method PUT repos/o/r/pulls/3/ccr/auto_merge');
  });
});

describe('vendored harness tools (.claude/harness/bin)', () => {
  it('allows gh-read and sync without arguments, relative or absolute', () => {
    allowed('node .claude/harness/bin/gh-read.mjs issue 1');
    allowed('node .claude/harness/bin/sync.mjs');
    allowed('node /repo/.claude/harness/bin/sync.mjs');
    allowed('cd /repo && node .claude/harness/bin/sync.mjs');
  });
  it('allows every run-lock form the orchestrate skill uses', () => {
    for (const args of ['acquire', `release ${'ab'.repeat(16)}`, 'alert guard', 'alert error']) {
      allowed(`node .claude/harness/bin/run-lock.mjs ${args}`);
    }
  });
  it('denies sync with arguments and install', () => {
    blocked('node .claude/harness/bin/sync.mjs x');
    blocked('node .claude/harness/bin/sync.mjs --force');
    blocked('node .claude/harness/bin/install.mjs /tmp/x');
  });
  it('denies harness scripts outside the project and dot-dot tricks', () => {
    blocked('node /tmp/x/bin/gh-read.mjs issue 1');
    blocked('node /x/bin/gh-read.mjs issue 1');
    blocked('node /other/.claude/harness/bin/sync.mjs');
    blocked('node .claude/harness/bin/../../../../tmp/x.mjs');
  });
  it('knows no $CLAUDE_PLUGIN_ROOT any more, also when the env var is set', () => {
    const deps = makeDeps({ env: { ...ACTIVE, CLAUDE_PLUGIN_ROOT: '/x' } });
    blocked('node $CLAUDE_PLUGIN_ROOT/bin/gh-read.mjs issue 1', deps);
    blocked('node ${CLAUDE_PLUGIN_ROOT}/bin/gh-read.mjs issue 1', deps);
    blocked('echo "$CLAUDE_PLUGIN_ROOT"', deps);
    blocked('node /x/bin/gh-read.mjs issue 1', deps);
    allowed('echo $HOME ${HOME} $?');
  });
  it('treats the script name case-insensitively for enqueue, sync and install', () => {
    blocked('node .claude/harness/bin/Install.mjs /tmp/x');
    blocked('node .claude/harness/bin/INSTALL.MJS');
    blocked('node .claude/harness/bin/SYNC.mjs x');
    blocked('node .claude/harness/bin/Sync.mjs --force');
    blocked('node .claude/harness/bin/Enqueue.mjs');
    blocked('node .claude/harness/bin/ENQUEUE.mjs 12');
    allowed('node .claude/harness/bin/Sync.mjs');
    allowed(`node .claude/harness/bin/Enqueue.mjs 12 ${SHA}`);
  });
});

describe('final review fixes', () => {
  /** @param {string} name @param {object} [input] @param {any} [deps] */
  const mcp = (name, input = {}, deps = makeDeps()) => decide({ tool_name: `mcp__github__${name}`, tool_input: input }, deps);

  describe('1: no external text through allowed reads', () => {
    it('denies gh search, gh repo and gh release view', () => {
      for (const c of [
        'gh search code foo', 'gh search repos foo', 'gh search commits foo', 'gh repo view', 'gh repo view evil/x',
        'gh repo list evil', 'gh repo clone evil/x', 'gh release view v1', 'gh label clone evil/x',
      ]) {
        blocked(c);
      }
    });
    it('denies gh commands aimed at another repository', () => {
      for (const c of [
        'gh pr diff 3 -R evil/x', 'gh pr diff 3 --repo evil/x', 'gh pr diff 3 --repo=evil/x', 'gh pr checks 3 -Revil/x',
        'gh run view 5 --log -R evil/x', 'gh release download v1 -R evil/x', 'gh pr diff https://github.com/evil/x/pull/3',
        'gh pr checkout https://github.com/evil/x/pull/3', 'gh run view https://github.com/evil/x/actions/runs/5',
      ]) {
        blocked(c);
      }
      blocked('gh issue create --repo nordbriselabs/harness --title t --label from:r --body-file /tmp/b.md');
      allowed('gh release list');
    });
    it('reads repo, contents, branches and refs only of origin', () => {
      for (const c of [
        'gh api repos/evil/x', 'gh api repos/evil/x/contents/README.md', 'gh api repos/evil/x/branches',
        'gh api repos/evil/x/branches/main', 'gh api repos/evil/x/git/refs/heads/main', 'gh api repos/o/evil/contents/a',
        'gh api repos/evil/r/contents/a', 'gh api repos/evil/x/milestones', 'gh api repos/evil/x/labels',
        'gh api repos/evil/x/pulls/3/files', 'gh api "repos/{owner}/x/contents/a"', 'gh api "repos/evil/{repo}/contents/a"',
      ]) {
        blocked(c);
      }
      for (const c of [
        'gh api repos/o/r', 'gh api repos/O/R/contents/a.ts', 'gh api repos/o/r/branches', 'gh api repos/o/r/git/refs/heads/main',
        'gh api "repos/{owner}/{repo}" --jq .full_name', 'gh api "repos/{owner}/{repo}/milestones?state=all"',
        'gh api "repos/{owner}/{repo}/contents/docs/a.md"', 'gh api repos/o/r/milestones',
      ]) {
        allowed(c);
      }
    });
    it('denies repo reads when origin cannot be read', () => {
      const deps = makeDeps({ repo: () => { throw new Error('no origin'); } });
      blocked('gh api repos/o/r/contents/a', deps);
    });
    it('denies git fetch from anything but origin', () => {
      for (const c of ['git fetch https://github.com/evil/x main', 'git fetch evil', 'git fetch --all', 'git fetch git@github.com:evil/x']) {
        blocked(c);
      }
      allowed('git fetch origin');
      allowed('git fetch');
      allowed('git fetch origin main');
    });
    it('denies MCP commit and search reads and file reads outside origin', () => {
      for (const n of ['list_commits', 'get_commit', 'search_code', 'search_repositories', 'search_users', 'search_commits']) {
        assert.equal(mcp(n, { owner: 'o', repo: 'r' }).allow, false, n);
      }
      assert.equal(mcp('get_file_contents', { owner: 'evil', repo: 'x', path: 'README.md' }).allow, false);
      assert.equal(mcp('get_file_contents', { owner: 'o', repo: 'x', path: 'a' }).allow, false);
      assert.equal(mcp('get_file_contents', { path: 'a' }).allow, false);
      assert.equal(mcp('get_file_contents', { owner: 'o', repo: 'r', path: 'a' }, makeDeps({ repo: () => { throw new Error('x'); } })).allow, false);
      assert.equal(mcp('get_file_contents', { owner: 'O', repo: 'R', path: 'src/a.ts' }).allow, true);
    });
    it('denies any GitHub MCP call aimed at another repository', () => {
      assert.equal(mcp('get_pull_request_diff', { owner: 'evil', repo: 'x', pullNumber: 3 }).allow, false);
      assert.equal(mcp('list_branches', { owner: 'evil', repo: 'x' }).allow, false);
      assert.equal(mcp('get_file_contents', { owner: 'evil', repo: 'x', path: 'a' }).allow, false);
    });
  });

  describe('2: founder controls stay in place', () => {
    it('denies removing on-hold or autopilot-stop with gh issue/pr edit', () => {
      for (const c of [
        'gh issue edit 3 --remove-label on-hold', 'gh issue edit 3 --remove-label=on-hold', 'gh pr edit 3 --remove-label autopilot-stop',
        'gh issue edit 3 --remove-label bug,on-hold', 'gh issue edit 3 --remove-label "bug, On-Hold"', 'gh issue edit 3 --remove-label AUTOPILOT-STOP',
        'gh issue edit 3 --remove-lab on-hold', 'gh issue edit 3 --remove on-hold', 'gh pr edit 3 --add-label x --remove-label=bug,autopilot-stop',
        'gh label edit on-hold --name x', 'gh label edit Autopilot-Stop --name x',
      ]) {
        blocked(c);
      }
      allowed('gh api -X POST repos/o/r/issues/3/labels -f "labels[]=on-hold"');
      allowed('gh api -X POST repos/o/r/issues/3/labels -f "labels[]=autopilot-stop"');
      allowed('node .claude/harness/bin/gh-write.mjs issue-create --title t --label on-hold --body-file /tmp/b.md');
    });
    it('denies API deletes, renames and label-set replacements of founder labels', () => {
      for (const c of [
        'gh api -X DELETE repos/o/r/issues/3/labels/on-hold', 'gh api -X DELETE repos/o/r/issues/3/labels/Autopilot-Stop',
        'gh api -X DELETE repos/o/r/labels/on-hold', 'gh api -X DELETE repos/o/r/labels/autopilot-stop',
        'gh api -X PATCH repos/o/r/labels/on-hold -f new_name=x', 'gh api -X DELETE repos/o/r/issues/3/labels',
        'gh api -X PUT repos/o/r/issues/3/labels -f "labels[]=bug"', 'gh api -X PATCH repos/o/r/issues/3 -f "labels[]=bug"',
        'gh api -X POST repos/o/r/issues/3 -f "labels[]=bug"',
      ]) {
        blocked(c);
      }
      allowed('gh api -X POST repos/o/r/issues/3/labels -f "labels[]=on-hold"');
      allowed('gh api -X POST repos/o/r/issues/3/labels -f "labels[]=autopilot-stop"');
      allowed('gh api -X DELETE repos/o/r/issues/3/labels/bug');
      allowed('gh api -X POST repos/o/r/issues -f title=t -f "labels[]=on-hold"');
    });
    it('denies MCP label removals and label-set replacements', () => {
      assert.equal(mcp('remove_issue_label', { owner: 'o', repo: 'r', issue_number: 3, label: 'on-hold' }).allow, false);
      assert.equal(mcp('update_issue', { owner: 'o', repo: 'r', issue_number: 3, labels: ['bug'] }).allow, false);
      assert.equal(mcp('issue_write', { method: 'update', owner: 'o', repo: 'r', issue_number: 3, labels: ['bug'] }).allow, false);
      assert.equal(mcp('label_write', { method: 'delete', owner: 'o', repo: 'r', name: 'Autopilot-Stop' }).allow, false);
      assert.equal(mcp('issue_write', { method: 'create', owner: 'o', repo: 'r', title: 't', labels: ['on-hold'] }).allow, false);
      assert.equal(mcp('remove_issue_label', { owner: 'o', repo: 'r', issue_number: 3, label: 'bug' }).allow, false);
    });
  });

  describe('4: guard-entry.mjs fails closed', () => {
    const entry = fileURLToPath(new URL('./guard-entry.mjs', import.meta.url));
    /** @param {string} file @param {string} stdin @param {Record<string, string>} env */
    const run = (file, stdin, env) =>
      spawnSync(process.execPath, [file], { input: stdin, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', CLAUDE_PROJECT_DIR: '/nonexistent', ...env } });
    const call = (/** @type {string} */ command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
    it('behaves like the guard', () => {
      assert.equal(run(entry, call('ls'), ACTIVE).status, 0);
      const res = run(entry, call('echo GUARD_SELFTEST'), ACTIVE);
      assert.equal(res.status, 2);
      assert.match(res.stderr, /guard active/);
      assert.equal(run(entry, 'not json', ACTIVE).status, 2);
      assert.equal(run(entry, call('git push origin main'), {}).status, 0);
    });
    it('exits 2 with a generic message when the guard cannot load', () => {
      for (const guard of [null, 'throw new Error("boom");\n', 'export const x = ;\n', 'export function runHook() { throw new Error("x"); }\n']) {
        const dir = mkdtempSync(path.join(tmpdir(), 'guard-entry-'));
        try {
          copyFileSync(entry, path.join(dir, 'guard-entry.mjs'));
          if (guard !== null) writeFileSync(path.join(dir, 'guard.mjs'), guard);
          for (const env of [ACTIVE, {}]) {
            const res = run(path.join(dir, 'guard-entry.mjs'), call('ls'), env);
            assert.equal(res.status, 2, String(guard));
            assert.match(res.stderr, /harness guard/i);
            assert.doesNotMatch(res.stderr, /boom|at file:/);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    });
  });
});

describe('GitHub porcelain is replaced by gh-read.mjs and gh-write.mjs (GraphQL/Actions blocked)', () => {
  const W = 'node .claude/harness/bin/gh-write.mjs';
  it('points gh pr diff and gh pr checks to gh-read.mjs', () => {
    assert.match(blocked('gh pr diff 3'), /gh-read\.mjs diff <n>/);
    assert.match(blocked('gh pr checks 3'), /gh-read\.mjs checks <n>/);
  });
  it('denies issue and PR porcelain writes and every gh run with one message', () => {
    const subs = ['create', 'comment', 'close', 'edit', 'reopen', 'ready', 'update-branch', 'checkout'];
    const commands = [
      ...subs.map((s) => `gh issue ${s} 3`), ...subs.map((s) => `gh pr ${s} 3`),
      'gh issue create -R nordbriselabs/harness --title t --label from:r --body-file /tmp/b.md',
      'gh pr create --title t --body-file /tmp/body.md', 'gh issue comment 3 --body-file /tmp/c.md',
      'gh run list', 'gh run view 5 --log-failed', 'gh run watch 5', 'gh run download 5', 'gh run rerun 5',
    ];
    for (const c of commands) {
      assert.equal(blocked(c), 'GraphQL/Actions are blocked in cloud sessions; use bin/gh-write.mjs (writes) or bin/gh-read.mjs (reads).', c);
    }
  });
  it('denies closing or reopening issues and PRs with gh api (gh-write checks the founder controls)', () => {
    for (const c of [
      'gh api -X PATCH repos/o/r/issues/3 -f state=closed', 'gh api -X POST repos/o/r/issues/3 -f state=closed',
      'gh api -X PATCH repos/o/r/issues/3 -F state=open', 'gh api repos/o/r/issues/3 -f state=closed',
      'gh api -X PATCH repos/o/r/pulls/3 -f state=closed', 'gh api -X PATCH repos/O/R/Pulls/3 -f state=closed',
      'gh api -X PATCH repos/o/r/issues/3 -f state_reason=completed -f state=closed',
    ]) {
      assert.match(blocked(c), /gh-write\.mjs (issue-close|pr-close)/, c);
    }
    allowed('gh api -X PATCH repos/o/r/milestones/2 -f state=closed');
  });
  it('denies renaming issues and PRs with gh api (the stop relies on the Autopilot title)', () => {
    for (const c of [
      'gh api -X PATCH repos/o/r/issues/1 -f title=x', 'gh api -X POST repos/o/r/issues/1 -f title=x', 'gh api repos/o/r/issues/1 -f title=x',
      'gh api -X PATCH repos/o/r/pulls/1 -f title=x', 'gh api -X PATCH repos/o/r/issues/1 -F title=x -f milestone=2',
    ]) {
      assert.match(blocked(c), /never rename issues or PRs/, c);
    }
    allowed('gh api repos/o/r/issues -f title=t -f body=b');
    allowed('gh api -X PATCH repos/o/r/milestones/2 -f title=v2');
  });
  it('denies reads of pull request code outside gh-read diff', () => {
    for (const c of [
      'gh api repos/o/r/pulls/99/files', 'gh api repos/o/r/pulls/99/files --jq .[].filename',
      'gh api "repos/o/r/contents/README.md?ref=refs/pull/99/head"', 'gh api "repos/o/r/contents/README.md?ref=pull/99/head"',
      'gh api "repos/o/r/contents/README.md?ref=refs%2Fpull%2F99%2Fhead"', 'gh api repos/o/r/git/refs/pull/99/head',
      'gh api repos/o/r/commits/refs/pull/99/head/check-runs', 'gh api -X GET repos/o/r/contents/README.md -f ref=refs/pull/99/head',
      'gh api "repos/o/r/contents/a?REF=Refs/Pull/9/head"',
    ]) {
      blocked(c);
    }
    allowed('gh api "repos/o/r/contents/README.md?ref=main"');
    allowed('gh api "repos/o/r/contents/README.md?ref=claude/x"');
  });
  it('git fetch is an allowlist: origin and plain branch names only', () => {
    for (const c of [
      'git fetch origin refs/pull/99/head', 'git fetch origin pull/99/head:x', 'git fetch origin +refs/pull/99/head:refs/remotes/pr',
      'git fetch origin REFS/PULL/99/head', `git fetch origin ${'a'.repeat(40)}`, 'git fetch origin abc1234',
      "git fetch origin 'refs/*:refs/x/*'", "git fetch origin '+refs/*:refs/remotes/x/*'", "git fetch origin 'refs/p*/99/head:refs/x'",
      `git fetch origin ${'a'.repeat(40)}:refs/x`, `git fetch origin +${'a'.repeat(40)}`, 'git fetch origin main:main', 'git fetch origin +main',
      'git fetch origin refs/tags/v1', 'git fetch origin refs/remotes/x', 'git fetch origin main..x', 'git fetch origin -p',
      'git fetch --prune origin', 'git fetch origin main --depth=1', 'git fetch main', 'git fetch origin .main', 'git fetch origin pull/9/head',
    ]) {
      blocked(c);
    }
    for (const c of ['git fetch', 'git fetch origin', 'git fetch origin main', 'git fetch origin claude/12-login', 'git fetch origin main claude/x', 'git fetch origin refs/heads/main']) {
      allowed(c);
    }
  });
  it('gh api git refs: only heads/ and tags/', () => {
    for (const c of ['gh api repos/o/r/git/ref/pull/99/head', 'gh api repos/o/r/git/refs/pull/99/head', 'gh api repos/o/r/git/ref/remotes/x', 'gh api repos/o/r/git/refs/notes/x']) {
      blocked(c);
    }
    for (const c of ['gh api repos/o/r/git/ref/heads/main', 'gh api repos/o/r/git/refs/heads/claude/x', 'gh api repos/o/r/git/refs/tags/v1', 'gh api repos/o/r/git/ref/tags/v1']) {
      allowed(c);
    }
  });
  it('gh api contents: ref only as a branch name, or absent', () => {
    for (const c of [
      `gh api "repos/o/r/contents/a.md?ref=${'a'.repeat(40)}"`, 'gh api "repos/o/r/contents/a.md?ref=abc1234"', 'gh api "repos/o/r/contents/a.md?ref=refs/tags/v1"',
      'gh api "repos/o/r/contents/a.md?x=1&ref=main..b"', `gh api -X GET repos/o/r/contents/a.md -f ref=${'b'.repeat(40)}`,
      'gh api -X GET repos/o/r/contents/a.md -F ref=@/tmp/f', 'gh api "repos/o/r/contents/a.md?ref="',
    ]) {
      blocked(c);
    }
    for (const c of [
      'gh api repos/o/r/contents/a.md', 'gh api "repos/o/r/contents/a.md?ref=main"', 'gh api "repos/o/r/contents/docs/a.md?ref=claude/12-x"',
      'gh api -X GET repos/o/r/contents/a.md -f ref=main', 'gh api "repos/{owner}/{repo}/milestones?state=all"',
    ]) {
      allowed(c);
    }
  });
  it('CI state is read only through gh-read checks (no check-run, check-suite or status reads)', () => {
    for (const c of [
      'gh api repos/o/r/commits/abc/check-runs', 'gh api repos/o/r/commits/abc/status', 'gh api repos/o/r/commits/abc/statuses',
      'gh api repos/o/r/check-runs/5', 'gh api repos/o/r/check-suites/5', `gh api repos/o/r/commits/${'a'.repeat(40)}/check-runs`,
    ]) {
      blocked(c);
    }
  });
  it('branch names that are hex-only of 4 to 40 chars are denied (could be short SHAs)', () => {
    for (const ref of ['abcd', 'DEADBEEF', 'a1b2c3', 'f'.repeat(40)]) {
      blocked(`git fetch origin ${ref}`);
      blocked(`gh api "repos/o/r/contents/a.md?ref=${ref}"`);
    }
    for (const ref of ['abc', 'main', 'beef-1', 'g1234', 'a'.repeat(41)]) allowed(`git fetch origin ${ref}`);
  });
  it('contents reads deny ref-like keys other than ref', () => {
    for (const c of [
      'gh api "repos/o/r/contents/a.md?refs=x"', 'gh api "repos/o/r/contents/a.md?ref_name=x"', 'gh api "repos/o/r/contents/a.md?REFX=main"',
      'gh api "repos/o/r/contents/a.md?ref=main&reference=x"', 'gh api -X GET repos/o/r/contents/a.md -f refs=x',
    ]) {
      blocked(c);
    }
    allowed('gh api "repos/o/r/contents/a.md?ref=main"');
    allowed('gh api "repos/o/r/contents/a.md?REF=main"');
  });
  it('gh api GET never sends a field from a file', () => {
    blocked('gh api -X GET repos/o/r/milestones -F state=@/tmp/f');
    blocked('gh api -X GET repos/o/r/branches -F x=@/tmp/f');
  });
  it('the commands the prompts use still pass', () => {
    for (const c of [
      'git fetch origin', 'git switch claude/fix-1', 'git switch -c claude/12-x origin/main', 'git merge --no-edit origin/main',
      'gh api "repos/{owner}/{repo}/milestones?state=all"', 'git log --oneline --since=2026-12-01 origin/main',
    ]) {
      allowed(c);
    }
  });
  it('denies other issue and PR subcommands too', () => {
    for (const c of ['gh issue develop 3', 'gh issue develop 3 --branch-repo evil/x', 'gh issue transfer 3 evil/x', 'gh issue delete 3', 'gh pr lock 3']) blocked(c);
  });
  it('checks gh-write body files like gh body files', () => {
    for (const c of [
      `${W} comment 3 --body-file /etc/passwd`, `${W} comment 3 --body-file ~/.config/gh/hosts.yml`, `${W} comment 3 --body-file -`,
      `${W} issue-create --title t --label bug --body-file /tmp/.env`, `${W} pr-create --title t --body-file=/etc/shadow`,
      `${W} harness-issue --title t --body-file /home/u/notes.md`, `${W} comment 3 --body-file`,
    ]) {
      blocked(c);
    }
    for (const c of [
      `${W} comment 3 --body-file /tmp/x.md`, `${W} harness-issue --title "Wunsch" --body-file /tmp/w.md`,
      `${W} issue-create --title "Add login" --label feature --milestone "v1" --body-file /tmp/i.md`,
      `${W} issue-close 3`, `${W} pr-close 3`, `${W} pr-update-branch 3`, `${W} milestone-create --title v1`, `${W} milestone-close 2`,
      'node /repo/.claude/harness/bin/gh-write.mjs comment 3 --body-file /tmp/x.md',
    ]) {
      allowed(c);
    }
  });
});

describe('AI Control Center and the generic runtime', () => {
  it('lets agents read the Control Center but not change it', () => {
    for (const c of ['status', 'providers', 'agents', 'assignments', 'runs', 'route --agent reviewer', 'recommend']) {
      allowed(`node .claude/harness/bin/ai.mjs ${c}`);
    }
    allowed('node .claude/harness/bin/ai.mjs');
    for (const c of ['set policy.allowBilledApi true', 'enable openai', 'disable claude', 'serve', 'bench', 'credentials set openai', 'providers test claude', 'providers check openai']) {
      assert.match(blocked(`node .claude/harness/bin/ai.mjs ${c}`), /agents only read/);
    }
  });
  it('allows the generic runtime entry point', () => allowed('node .claude/harness/bin/agent-run.mjs reviewer --task-file /tmp/t.md'));
  it('keeps the vendored lib/ out of direct execution', () => {
    assert.match(blocked('node .claude/harness/lib/config.mjs'), /rule/);
  });
  it('blocks reads of the credential store and state', () => {
    assert.match(blocked('cat ~/.config/nordbrise-harness/credentials.json'), /credential store/);
    assert.match(blocked('cat /home/u/.nordbrise-harness/x/audit.jsonl'), /credential store/);
  });
  it('blocks /proc and /dev for every command: /proc/<pid>/environ holds provider keys', () => {
    for (const c of ['cat /proc/self/environ', 'grep -a KEY /proc/1234/environ', 'cat "/pr?c/self/environ"', 'cat ../../../../proc/self/status',
      'head -c 100 /dev/urandom', 'echo x > /dev/tcp/example.com/80', 'cat //proc/self/environ', 'cat "/*/self/environ"']) {
      assert.match(blocked(c), /\/proc and \/dev are off limits/, c);
    }
    blocked('cat /*/self/environ');
    for (const c of ['npm test 2>/dev/null', 'ls > /dev/null 2>&1', 'cat src/proc/a.txt']) allowed(c);
  });
  it('blocks the credential store for read tools and recursive readers, also via XDG_CONFIG_HOME and HARNESS_STATE_DIR', () => {
    const deps = makeDeps();
    const home = deps.env.HOME;
    const read = (tool, input, d = deps) => decide({ tool_name: tool, tool_input: input }, d);
    assert.equal(read('Read', { file_path: `${home}/.config/nordbrise-harness/credentials.json` }).allow, false);
    assert.equal(read('Grep', { pattern: 'sk-', path: `${home}/.config` }).allow, false);
    assert.equal(read('Grep', { pattern: 'sk-', path: home }).allow, false);
    assert.equal(read('Glob', { pattern: '**/*', path: '/' }).allow, false);
    assert.equal(read('Read', { file_path: '/proc/self/environ' }).allow, false);
    assert.equal(read('Read', { file_path: `${home}/.config/other/x.json` }).allow, true);
    assert.equal(read('Grep', { pattern: 'TODO' }).allow, true);
    assert.equal(read('Read', { file_path: 'src/a.ts' }).allow, true);
    const xdg = makeDeps({ env: { ...deps.env, XDG_CONFIG_HOME: '/srv/cfg', HARNESS_STATE_DIR: '/srv/state' } });
    assert.equal(read('Read', { file_path: '/srv/cfg/nordbrise-harness/x' }, xdg).allow, false);
    assert.equal(read('Grep', { pattern: 'x', path: '/srv' }, xdg).allow, false);
    for (const c of ['grep -r . ~/.config', 'rg -uu --hidden . ~', 'grep -r sk- $HOME', 'cp -r ~/.config /tmp/x']) {
      assert.match(blocked(c), /credential store/, c);
    }
    allowed('grep -rn TODO src');
  });
  it('blocks writes to the AI config, a rule file', () => {
    const v = decide({ tool_name: 'Write', tool_input: { file_path: '/repo/.claude/harness.config.json' } }, makeDeps());
    assert.equal(v.allow, false);
  });
});
