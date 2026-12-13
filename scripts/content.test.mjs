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
