import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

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
