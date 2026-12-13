import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDiff,
  parseNameStatus,
  parseAddedLines,
  touchesRulePaths,
} from './check-diff.mjs';

const MIG = 'server/internal/db/migrations/';

function run({ names = '', diff = '', exists = () => false, claudeMdOk = () => true, migrationsPath } = {}) {
  return checkDiff(
    { base: 'BASE', migrationsPath },
    { nameStatus: () => names, diff: () => diff, exists, claudeMdOk },
  );
}

function added(file, ...lines) {
  return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
}

test('parseNameStatus handles plain and rename rows', () => {
  assert.deepEqual(parseNameStatus('M\ta.go\nR100\told.go\tnew.go\n'), [
    { status: 'M', path: 'a.go' },
    { status: 'R100', oldPath: 'old.go', path: 'new.go' },
  ]);
});

test('parseAddedLines only takes hunk lines, with the file name', () => {
  const diff = added('a.ts', 'one', '++two');
  assert.deepEqual(parseAddedLines(diff), [
    { file: 'a.ts', line: 'one' },
    { file: 'a.ts', line: '++two' },
  ]);
});

test('clean diff has no violations', () => {
  assert.deepEqual(run({ names: 'M\tsrc/a.ts\n', diff: added('src/a.ts', 'const x = 1;') }), []);
});

test('skipped tests: positive and negative', () => {
  for (const [file, line] of [
    ['a.test.ts', "it.skip('x', () => {})"],
    ['a.test.ts', "describe.skip('x', () => {})"],
    ['a.test.ts', "xit('x', () => {})"],
    ['a_test.go', '\tt.Skip("later")'],
  ]) {
    const v = run({ names: `M\t${file}\n`, diff: added(file, line) });
    assert.equal(v.length, 1, `${file}: ${line}`);
    assert.match(v[0], new RegExp(file.replace('.', '\\.')));
  }
  assert.deepEqual(run({ diff: added('a.test.ts', "it('x', () => {})", 'const skip = 1;') }), []);
  assert.deepEqual(run({ diff: added('README.md', 'use it.skip( sparingly') }), []);
});

test('deleted test files: positive and negative', () => {
  assert.equal(run({ names: 'D\tsrc/a.test.ts\n' }).length, 1);
  assert.equal(run({ names: 'D\tserver/a_test.go\n' }).length, 1);
  assert.equal(run({ names: 'D\tsrc/a.ts\n' }).length, 0);
  assert.equal(run({ names: 'A\tsrc/a.test.ts\n' }).length, 0);
});

test('renaming a test file to a non-test name counts as deleting it', () => {
  assert.equal(run({ names: 'R90\tsrc/a.test.ts\tsrc/a.ts\n' }).length, 1);
  assert.equal(run({ names: 'R90\tsrc/a.test.ts\tsrc/b.test.ts\n' }).length, 0);
});

test('eslint-disable and ts-ignore: positive and negative', () => {
  assert.equal(run({ diff: added('a.ts', '// eslint-disable-next-line no-x') }).length, 1);
  assert.equal(run({ diff: added('a.ts', '// @ts-ignore') }).length, 1);
  assert.equal(run({ diff: added('a.ts', '// @ts-nocheck') }).length, 1);
  assert.equal(run({ diff: added('a.ts', '// all good') }).length, 0);
  assert.equal(run({ diff: added('notes.md', 'we never use eslint-disable') }).length, 0);
});

test('secrets: positive and negative, never echoing the secret', () => {
  const secrets = [
    '-----BEGIN RSA PRIVATE KEY-----',
    '-----BEGIN PRIVATE KEY-----',
    'token = ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4',
    'github_pat_' + '11ABCDEFG0abcdefghij_klmnopqrstuv',
    'key: sk-' + 'ant-api03-AbCdEfGhIjKlMnOpQrSt',
  ];
  for (const s of secrets) {
    const v = run({ diff: added('config.yml', s) });
    assert.equal(v.length, 1, s);
    assert.match(v[0], /config\.yml/);
    assert.ok(!v[0].includes(s.slice(-12)), 'violation must not echo the secret');
  }
  for (const ok of ['task-management-system-overview', 'disk-usage-report-generator-x', 'sk-short', 'ghp_short']) {
    assert.deepEqual(run({ diff: added('a.md', ok) }), [], ok);
  }
});

test('migrations: modified, deleted and renamed-away violate; newly created does not', () => {
  const mp = MIG;
  assert.equal(run({ migrationsPath: mp, names: `M\t${MIG}0001_init.sql\n` }).length, 1);
  assert.equal(run({ migrationsPath: mp, names: `D\t${MIG}0001_init.sql\n` }).length, 1);
  assert.equal(run({ migrationsPath: mp, names: `R100\t${MIG}0001_init.sql\t${MIG}0001_x.sql\n` }).length, 1);
  assert.deepEqual(run({ migrationsPath: mp, names: `A\t${MIG}0002_new.sql\n` }), []);
  assert.deepEqual(run({ names: `M\t${MIG}0001_init.sql\n` }), []); // no migrationsPath given
  assert.deepEqual(run({ migrationsPath: mp, names: 'M\tsrc/a.ts\n' }), []);
});

test('migrationsPath without trailing slash does not match a sibling directory', () => {
  assert.equal(run({ migrationsPath: 'db/migrations', names: 'M\tdb/migrations/1.sql\n' }).length, 1);
  assert.equal(run({ migrationsPath: 'db/migrations', names: 'M\tdb/migrations-old/1.sql\n' }).length, 0);
});

test('project CLAUDE.md over the limit violates; ok or deleted does not', () => {
  const read = [];
  const over = run({ names: 'M\tCLAUDE.md\n', claudeMdOk: (f) => (read.push(f), false) });
  assert.equal(over.length, 1);
  assert.deepEqual(read, ['CLAUDE.md']);
  assert.equal(run({ names: 'M\tCLAUDE.md\n', claudeMdOk: () => true }).length, 0);
  assert.equal(run({ names: 'D\tCLAUDE.md\n', claudeMdOk: () => false }).length, 0);
  assert.equal(run({ names: 'M\tsrc/a.ts\n', claudeMdOk: () => false }).length, 0);
});

test('touchesRulePaths covers new and old paths', () => {
  assert.equal(touchesRulePaths(parseNameStatus('M\tsrc/a.ts\n')), false);
  assert.equal(touchesRulePaths(parseNameStatus('M\t.github/workflows/x.yml\n')), true);
  assert.equal(touchesRulePaths(parseNameStatus('R90\tCLAUDE.md\tdocs/c.md\n')), true);
  assert.equal(touchesRulePaths([]), false);
});
