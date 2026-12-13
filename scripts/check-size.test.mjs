import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { checkSize, checkProjectClaudeMd } from './check-size.mjs';

const lines = (n) => 'x\n'.repeat(n);

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'check-size-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  return root;
}

test('regeln.md with 199 lines is ok', () => {
  assert.deepEqual(checkSize(fixture({ 'regeln.md': lines(199) })), []);
});

test('regeln.md with 200 lines is a violation', () => {
  assert.deepEqual(checkSize(fixture({ 'regeln.md': lines(200) })), [
    { file: 'regeln.md', lines: 200, max: 199 },
  ]);
});

test('agents/x.md with 120 lines is a violation', () => {
  assert.deepEqual(checkSize(fixture({ 'agents/x.md': lines(120) })), [
    { file: 'agents/x.md', lines: 120, max: 119 },
  ]);
});

test('skills/y/SKILL.md with 119 lines is ok', () => {
  assert.deepEqual(checkSize(fixture({ 'skills/y/SKILL.md': lines(119) })), []);
});

test('last line without trailing newline counts', () => {
  const root = fixture({ 'regeln.md': lines(199) + 'last' });
  assert.equal(checkSize(root).length, 1);
});

test('missing regeln.md, agents/ and skills/ yield no violations', () => {
  assert.deepEqual(checkSize(fixture({ 'README.md': 'hi\n' })), []);
});

test('checkProjectClaudeMd: 80 lines true, 81 false', () => {
  const root = fixture({ 'a/CLAUDE.md': lines(80), 'b/CLAUDE.md': lines(81) });
  assert.equal(checkProjectClaudeMd(join(root, 'a/CLAUDE.md')), true);
  assert.equal(checkProjectClaudeMd(join(root, 'b/CLAUDE.md')), false);
});
