import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkProjectClaudeMd } from './check-size.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

const AGENTS = ['planner', 'implementer', 'reviewer', 'security-reviewer'];
const DATA_RULE =
  'User data leaves the device only end-to-end encrypted, only to devices or people the user chose, ' +
  'and never through a server of nordbriselabs or a third party that can read it.';
const SECTIONS = ['Hard limits', 'Reading GitHub', 'Ways of working', 'ADRs', 'When a hard limit is hit', 'Project addendum'];

/** Collapse line breaks so wrapped sentences still match. */
const flat = (text) => text.replace(/\s+/g, ' ');

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-z]+):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2].trim();
  }
  return { fields, body: text.slice(m[0].length) };
}

test('regeln.md states the data rule verbatim', () => {
  assert.ok(flat(read('regeln.md')).includes(DATA_RULE));
});

test('regeln.md states the zero-cost limit', () => {
  assert.match(read('regeln.md'), /cost is always zero/i);
});

test('regeln.md names the gh-read tool by its vendored path', () => {
  assert.ok(read('regeln.md').includes('node .claude/harness/bin/gh-read.mjs'));
});

test('regeln.md has the required sections', () => {
  const headings = read('regeln.md').split('\n').filter((l) => /^#{1,3} /.test(l)).map((l) => l.replace(/^#+ /, '').trim());
  for (const s of SECTIONS) assert.ok(headings.includes(s), `missing section: ${s}`);
});

for (const name of AGENTS) {
  test(`agents/${name}.md has frontmatter with name and description`, () => {
    const fm = frontmatter(read(`agents/${name}.md`));
    assert.ok(fm, 'no frontmatter');
    assert.equal(fm.fields.name, name);
    assert.ok(fm.fields.description && fm.fields.description.length > 20, 'description missing or too short');
  });

  test(`agents/${name}.md tells the agent to read regeln.md first`, () => {
    const { body } = frontmatter(read(`agents/${name}.md`));
    const firstParagraph = body.trim().split('\n\n')[0];
    assert.ok(firstParagraph.includes('.claude/harness/regeln.md'), firstParagraph);
  });

  test(`agents/${name}.md does not mention needs-decision`, () => {
    assert.ok(!read(`agents/${name}.md`).includes('needs-decision'));
  });
}

for (const rel of ['regeln.md', ...AGENTS.map((n) => `agents/${n}.md`)]) {
  test(`${rel} has no stale names from the plugin era`, () => {
    const text = read(rel);
    assert.ok(!text.includes('merge-ready'), 'mentions merge-ready');
    assert.ok(!text.includes('CLAUDE_PLUGIN_ROOT'), 'mentions CLAUDE_PLUGIN_ROOT');
    assert.doesNotMatch(text, /harness:[\w-]/, 'uses a harness: prefix');
  });
}

const PROPOSAL_SECTIONS = [
  'Ziel', 'Umfang', 'Nicht dabei', 'Geplante Issues', 'Eigene Idee des Teams',
  'Abgelehnt (harte Grenzen)', 'Offene Punkte aus dem alten Ablauf',
];

test('planner.md names every milestone proposal section', () => {
  const text = read('agents/planner.md');
  for (const s of PROPOSAL_SECTIONS) assert.ok(text.includes(`**${s}**`), `missing proposal section: ${s}`);
});

test('planner.md defines the revised-at marker for revisions', () => {
  assert.ok(read('agents/planner.md').includes('<!-- revised-at: <ISO-8601 UTC> -->'));
});

test('the milestone proposal does not carry a Getroffene Annahmen section', () => {
  assert.ok(!read('agents/planner.md').includes('Getroffene Annahmen'));
});

test('regeln.md lists the gh-read comment-reactions kind', () => {
  assert.ok(read('regeln.md').includes('`comment-reactions <comment-id>`'));
});

test('regeln.md writes the harness label as from:<repo>', () => {
  assert.ok(!read('regeln.md').includes('from:<project>'));
});

test('skills/orchestrate/SKILL.md has frontmatter name: orchestrate and a description', () => {
  const fm = frontmatter(read('skills/orchestrate/SKILL.md'));
  assert.ok(fm, 'no frontmatter');
  assert.equal(fm.fields.name, 'orchestrate');
  assert.ok(fm.fields.description && fm.fields.description.length > 20, 'description missing or too short');
});

test('skills/orchestrate/SKILL.md names the guard selftest, the run lock, sync and enqueue', () => {
  const text = read('skills/orchestrate/SKILL.md');
  for (const s of ['GUARD_SELFTEST', 'run-lock.mjs acquire', 'run-lock.mjs release', 'sync.mjs', 'enqueue.mjs']) {
    assert.ok(text.includes(s), `missing: ${s}`);
  }
  assert.ok(!text.includes('merge-ready'), 'mentions merge-ready');
  assert.ok(!text.includes('CLAUDE_PLUGIN_ROOT'), 'mentions CLAUDE_PLUGIN_ROOT');
  assert.doesNotMatch(text, /harness:[\w-]/, 'uses a harness: prefix');
});

test('skills/orchestrate/SKILL.md alerts on guard failure, passes the nonce, skips sync PRs, reviews by structure', () => {
  const text = read('skills/orchestrate/SKILL.md');
  for (const s of ['run-lock.mjs alert guard', 'run-lock.mjs alert error', 'run-lock.mjs release <nonce>', 'acquired #A <nonce>', 'claude/harness-sync-', '`queued`']) {
    assert.ok(text.includes(s), `missing: ${s}`);
  }
  assert.ok(!text.includes('review-clean'), 'review state must not come from comment markers');
});

test('skills/propose-milestone/SKILL.md has frontmatter name: propose-milestone and a description', () => {
  const fm = frontmatter(read('skills/propose-milestone/SKILL.md'));
  assert.ok(fm, 'no frontmatter');
  assert.equal(fm.fields.name, 'propose-milestone');
  assert.ok(fm.fields.description && fm.fields.description.length > 20, 'description missing or too short');
});

test('skills/propose-milestone/SKILL.md names the state tool, the revision marker, pushes and every proposal section', () => {
  const text = read('skills/propose-milestone/SKILL.md');
  for (const s of ['milestone-state.mjs', 'revised-at', 'PushNotification', '<!-- milestone: reminded -->',
    '<!-- milestone: started -->', '<!-- milestone: final-report -->', 'Startet in 2 Tagen', 'Gestartet',
    '`close`', 'leave the milestone alone']) {
    assert.ok(text.includes(s), `missing: ${s}`);
  }
  for (const s of PROPOSAL_SECTIONS) assert.ok(text.includes(s), `missing proposal section: ${s}`);
  assert.ok(!text.includes('merge-ready'), 'mentions merge-ready');
  assert.ok(!text.includes('CLAUDE_PLUGIN_ROOT'), 'mentions CLAUDE_PLUGIN_ROOT');
  assert.ok(!text.includes('run-lock.mjs'), 'must not touch the run lock');
  assert.doesNotMatch(text, /harness:[\w-]/, 'uses a harness: prefix');
});

test('README.md names the setup values and stays within 120 lines', () => {
  const text = read('README.md');
  for (const s of ['HARNESS_AUTONOMOUS=1', '/orchestrate', 'autopilot-stop', 'Triage', 'Code Owner', 'Harness-Update <sha7>']) {
    assert.ok(text.includes(s), `missing: ${s}`);
  }
  assert.ok(!text.includes('merge-ready'), 'mentions merge-ready');
  assert.ok(!text.toLowerCase().includes('harness:'), 'uses a harness: prefix');
  assert.ok(text.split('\n').length - 1 <= 120, 'README.md has more than 120 lines');
});

test('templates/project/CLAUDE.md is short and imports the vendored rules', () => {
  assert.ok(checkProjectClaudeMd(join(root, 'templates/project/CLAUDE.md')), 'more than 80 lines');
  const text = read('templates/project/CLAUDE.md');
  assert.ok(text.includes('.claude/harness/regeln.md'), 'does not point to regeln.md');
  assert.match(text, /^@\.claude\/harness\/regeln\.md$/m, 'no import line');
  assert.ok(text.includes('<projekt>'), 'no <projekt> placeholder');
});

test('templates/project/LEITLINIE.md has the four headings', () => {
  const text = read('templates/project/LEITLINIE.md');
  for (const h of ['Was die App ist', 'Für wen', 'Was sie nie wird', 'Woran wir merken, dass sie fertig ist']) {
    assert.match(text, new RegExp(`^## ${h}$`, 'm'), `missing heading: ${h}`);
  }
  assert.ok(text.includes('<projekt>'), 'no <projekt> placeholder');
});

test('templates/project/ci.yml calls guardrails on pull_request and merge_group only', () => {
  const text = read('templates/project/ci.yml');
  assert.ok(text.includes('nordbriselabs/harness/.github/workflows/guardrails.yml@main'), 'does not call guardrails.yml@main');
  assert.ok(!text.includes('pull_request_target'), 'mentions pull_request_target');
  assert.match(text, /^ {2}pull_request:$/m, 'no pull_request trigger');
  assert.match(text, /^ {2}merge_group:$/m, 'no merge_group trigger');
});

test('templates/project/CODEOWNERS owns only rule paths', () => {
  const rules = read('templates/project/CODEOWNERS').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
  assert.ok(rules.length > 0, 'no rules');
  for (const l of rules) {
    const [pattern, owner, ...rest] = l.trim().split(/\s+/);
    assert.equal(owner, '@Waschndolos', l);
    assert.equal(rest.length, 0, l);
    assert.notEqual(pattern, '*', 'catch-all pattern would make every bot PR wait for the founder');
  }
  const patterns = rules.map((l) => l.trim().split(/\s+/)[0]);
  const owned = (file) => patterns.some((p) => codeownersMatch(p, file));
  for (const f of ['CLAUDE.md', 'sub/CLAUDE.md', 'LEITLINIE.md', 'docs/LEITLINIE.md', '.claude/x/y',
    '.github/workflows/ci.yml', 'LICENSE', 'LICENCE.txt', 'NOTICE', 'CODEOWNERS', '.github/CODEOWNERS',
    'app.json', 'app.config.ts', 'eas.json', 'src-tauri/tauri.conf.json', 'x/src-tauri/tauri.conf.json', '.mcp.json']) {
    assert.ok(owned(f), `not owned: ${f}`);
  }
  for (const f of ['src/main.ts', 'README.md', 'docs/notes.md', 'tauri.conf.json', 'src/app.ts']) {
    assert.ok(!owned(f), `owned but no rule file: ${f}`);
  }
});

/**
 * The subset of CODEOWNERS (gitignore) matching the template uses: `*` within one segment, a
 * leading `**\/` for any depth, a trailing `/` for a directory, and patterns without an inner
 * slash match at any depth.
 */
function codeownersMatch(pattern, file) {
  const dir = pattern.endsWith('/');
  let p = dir ? pattern.slice(0, -1) : pattern;
  let anyDepth = !p.includes('/');
  if (p.startsWith('**/')) { p = p.slice(3); anyDepth = true; }
  const body = p.split('/').map((seg) => seg.split('*').map((t) => t.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('/');
  const re = new RegExp(`${anyDepth ? '(^|/)' : '^'}${body}${dir ? '/' : '$'}`);
  return re.test(file);
}

test('codeownersMatch follows the gitignore subset', () => {
  assert.ok(codeownersMatch('CLAUDE.md', 'a/b/CLAUDE.md'));
  assert.ok(!codeownersMatch('CLAUDE.md', 'a/NOTCLAUDE.md'));
  assert.ok(codeownersMatch('.claude/', 'x/.claude/y'));
  assert.ok(!codeownersMatch('.claude/', '.claude'));
  assert.ok(codeownersMatch('app.config.*', 'app.config.ts'));
  assert.ok(!codeownersMatch('app.config.*', 'app.config/x'));
  assert.ok(codeownersMatch('**/src-tauri/tauri.conf.json', 'src-tauri/tauri.conf.json'));
  assert.ok(!codeownersMatch('src-tauri/tauri.conf.json', 'x/src-tauri/tauri.conf.json'));
});

test('README.md covers bot token scope, workflow permissions, tag ruleset and squash message', () => {
  const text = read('README.md');
  for (const s of ['`workflow`', 'Workflow permissions', 'Read repository contents', '`v*`', 'Pull request title']) {
    assert.ok(text.includes(s), `missing: ${s}`);
  }
});

test('skills/orchestrate/SKILL.md updates a branch only on conflicts and reviews Dependabot PRs twice', () => {
  const text = flat(read('skills/orchestrate/SKILL.md'));
  assert.ok(!text.includes('origin/<branch>..origin/main'), 'still updates a branch merely because it is behind');
  assert.match(text, /merge queue/i);
  const step4 = text.slice(text.indexOf('## Step 4'), text.indexOf('## Step 5'));
  assert.ok(step4.includes('`reviewer`') && step4.includes('`security-reviewer`'), 'Dependabot PRs need reviewer and security-reviewer');
  assert.ok(step4.includes('gh-write.mjs dependabot-rebase <n>'), 'conflicting Dependabot PRs get a rebase request');
  assert.ok(step4.includes('enqueue.mjs <n> <sha>'), 'reviewed Dependabot PRs go through enqueue.mjs');
});

test('docs/design.md notes the vendored install and HARNESS_AUTONOMOUS=1 at the top', () => {
  const top = read('docs/design.md').split('## 1.')[0];
  for (const s of ['Änderung nach dem Spike', 'docs/spike-2026-12.md', 'HARNESS_AUTONOMOUS=1']) assert.ok(top.includes(s), `missing: ${s}`);
});

test('templates/project/CLAUDE.md asks for commands the guard allows', () => {
  const text = flat(read('templates/project/CLAUDE.md'));
  for (const s of ['guard', 'npm', 'pnpm', 'pytest', './script.sh', 'Autopilot']) assert.ok(text.includes(s), `missing: ${s}`);
});

test('regeln.md updates a branch with git merge --no-edit origin/main', () => {
  assert.ok(read('regeln.md').includes('`git merge --no-edit origin/main`'));
});

/** regeln.md, every file in agents/ and every skills/<name>/SKILL.md, found on disk (not a fixed list). */
const PROMPT_FILES = [
  'regeln.md',
  ...readdirSync(join(root, 'agents')).filter((f) => f.endsWith('.md')).map((f) => `agents/${f}`),
  ...readdirSync(join(root, 'skills'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => `skills/${d.name}/SKILL.md`),
];

test('the prompt file scan finds the agents and skills', () => {
  for (const f of [...AGENTS.map((n) => `agents/${n}.md`), 'skills/orchestrate/SKILL.md', 'skills/propose-milestone/SKILL.md']) {
    assert.ok(PROMPT_FILES.includes(f), f);
  }
});

test('prompts say that no checks yet counts as running and what null from gh-read means', () => {
  for (const f of ['regeln.md', 'skills/orchestrate/SKILL.md', 'agents/implementer.md', 'agents/reviewer.md']) {
    assert.match(flat(read(f)).toLowerCase(), /no checks yet counts as running/, f);
  }
  assert.match(flat(read('regeln.md')), /`null` from gh-read means the author is not allowed/);
});

test('prompts never use gh issue/pr/run porcelain, except in the sentence that says it does not work', () => {
  for (const file of PROMPT_FILES) {
    // Whole sentences, so a wrapped "does not work" sentence still counts as one.
    for (const sentence of flat(read(file)).split(/(?<=\.)\s+/)) {
      if (/gh (issue|pr|run)[ `]/.test(sentence)) assert.match(sentence, /do(es)? not work/, `${file}: ${sentence}`);
    }
  }
});

test('regeln.md names gh-write.mjs, its kinds and the gh-read diff and checks kinds', () => {
  const text = read('regeln.md');
  assert.ok(text.includes('node .claude/harness/bin/gh-write.mjs'));
  for (const kind of ['issue-create', 'comment <n>', 'issue-close', 'pr-create', 'pr-close', 'pr-update-branch', 'dependabot-rebase <n>', 'milestone-create', 'milestone-close', 'harness-issue', '`diff <n>`', '`checks <n> [--wait <s>]`']) {
    assert.ok(text.includes(kind), `missing: ${kind}`);
  }
  assert.match(flat(text), /GraphQL and Actions APIs are not reachable from cloud sessions/);
});

test('propose-milestone writes milestones through gh-write, not gh api', () => {
  const text = read('skills/propose-milestone/SKILL.md');
  assert.ok(text.includes('gh-write.mjs milestone-create') && text.includes('gh-write.mjs milestone-close'));
  assert.doesNotMatch(text, /gh api -X|--jq \.full_name/);
});

test('sync-projects is paused (PR #10): no automatic trigger, manual dispatch only', () => {
  const active = read('.github/workflows/sync-projects.yml').replace(/^\s*#.*$/gm, '');
  assert.ok(!active.includes('workflow_run:'), 'the automatic trigger after self-test is off while paused');
  assert.ok(active.includes('workflow_dispatch:'));
});

test('sync-projects runs sync.mjs only after a green self-test on a push to main', () => {
  // While paused, the workflow_run trigger is commented out; it must come back unchanged.
  const text = read('.github/workflows/sync-projects.yml');
  for (const s of ['workflow_run:', 'workflows: [self-test]', 'branches: [main]',
    "github.event.workflow_run.conclusion == 'success'", "github.event.workflow_run.event == 'push'",
    'secrets.HARNESS_SYNC_TOKEN', 'node .claude/harness/bin/sync.mjs', 'permissions:\n  contents: read']) {
    assert.ok(text.includes(s), `missing: ${s}`);
  }
  assert.ok(!/pull_request/.test(text.replace(/^#.*$/gm, '')), 'the token must never run for pull requests');
  assert.ok(read('README.md').includes('HARNESS_SYNC_TOKEN'), 'README explains the secret');
});

test('orchestrate waits for CI in the run and lists briefly', () => {
  const text = flat(read('skills/orchestrate/SKILL.md'));
  for (const s of ['checks <n> --wait 480', 'Bash timeout 600000', 'pulls --brief', 'issues --brief']) assert.ok(text.includes(s), `missing: ${s}`);
});

test('orchestrate runs reviewers in parallel, never in a worktree, and never downgrades security', () => {
  const text = flat(read('skills/orchestrate/SKILL.md'));
  assert.ok(text.includes('so both run in parallel'));
  assert.ok(text.includes('never use `isolation: worktree`'));
  assert.ok(text.includes('the `security-reviewer` always, runs on the default model'));
  assert.ok(text.includes('<!-- reviewed: reviewer <sha> -->') && text.includes('<!-- reviewed: security-reviewer <sha> -->'));
  assert.ok(text.includes('any other agent does a full review'));
  assert.ok(text.includes('at most 45 minutes per run'));
});

test('implementer runs precheck before every push and reports only checks it ran', () => {
  const text = flat(read('agents/implementer.md'));
  assert.ok(text.includes('node .claude/harness/bin/precheck.mjs'));
  assert.ok(text.includes('Report only results of checks you actually ran'));
});

test('reviewers re-review the fix diff but fully after a merge of main', () => {
  assert.ok(flat(read('agents/reviewer.md')).includes('git log --merges --oneline <old>..<head>'));
  assert.ok(flat(read('agents/reviewer.md')).includes('or `<old>` cannot be found, do the full review'));
  assert.ok(flat(read('agents/security-reviewer.md')).includes('only from a SHA you yourself reviewed'));
});
