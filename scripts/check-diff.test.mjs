import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkDiff,
  parseNameStatus,
  parseAddedLines,
  touchesRulePaths,
  gitDeps,
} from './check-diff.mjs';

const MIG = 'server/internal/db/migrations/';

// Fixtures are written as readable tab rows; git emits them NUL-separated (-z).
const toZ = (rows) => rows.split('\n').filter(Boolean).map((r) => r.replaceAll('\t', '\0')).join('\0') + (rows ? '\0' : '');

function run({ names = '', diff = '', exists = () => false, claudeMdOk = () => true, migrationsPath, migrationsMutable } = {}) {
  return checkDiff(
    { base: 'BASE', migrationsPath, migrationsMutable },
    { nameStatus: () => toZ(names), diff: () => diff, exists, claudeMdOk },
  );
}

function added(file, ...lines) {
  return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
}

test('parseNameStatus handles plain and rename rows', () => {
  assert.deepEqual(parseNameStatus(toZ('M\ta.go\nR100\told.go\tnew.go\n')), [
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

test('migrations: a listed mutable file may be modified, never deleted or renamed', () => {
  const mp = MIG;
  const mm = 'meta/_journal.json';
  assert.deepEqual(run({ migrationsPath: mp, migrationsMutable: mm, names: `M\t${MIG}meta/_journal.json\n` }), []);
  assert.equal(run({ migrationsPath: mp, migrationsMutable: mm, names: `D\t${MIG}meta/_journal.json\n` }).length, 1);
  assert.equal(run({ migrationsPath: mp, migrationsMutable: mm, names: `R100\t${MIG}meta/_journal.json\t${MIG}meta/j.json\n` }).length, 1);
  assert.equal(run({ migrationsPath: mp, migrationsMutable: mm, names: `M\t${MIG}0001_init.sql\n` }).length, 1);
  // exact paths only: no prefix or nested match
  assert.equal(run({ migrationsPath: mp, migrationsMutable: 'meta', names: `M\t${MIG}meta/_journal.json\n` }).length, 1);
  assert.equal(run({ migrationsPath: mp, migrationsMutable: mm, names: `M\t${MIG}x/meta/_journal.json\n` }).length, 1);
  assert.deepEqual(run({ migrationsPath: mp, migrationsMutable: ' meta/_journal.json , other.json', names: `M\t${MIG}other.json\n` }), []);
});

test('focused tests: positive and negative', () => {
  for (const line of ["it.only('x', () => {})", "describe.only('x', () => {})", "test.only('x', () => {})", "fit('x', () => {})", "fdescribe('x', () => {})"]) {
    assert.equal(run({ diff: added('a.test.ts', line) }).length, 1, line);
    assert.equal(run({ diff: added('src/a.spec.js', line) }).length, 1, line);
  }
  // product code may call fit() or .only(); only test files are checked
  assert.deepEqual(run({ diff: added('src/image.ts', 'const s = fit(box);', 'list.only(x)') }), []);
  assert.deepEqual(run({ diff: added('a.test.ts', "it('fits', () => outfit(x))") }), []);
});

test('ts-expect-error counts like ts-ignore', () => {
  assert.equal(run({ diff: added('a.ts', '// @ts-expect-error wrong type') }).length, 1);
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
  assert.equal(touchesRulePaths(parseNameStatus(toZ('M\tsrc/a.ts\n'))), false);
  assert.equal(touchesRulePaths(parseNameStatus(toZ('M\t.github/workflows/x.yml\n'))), true);
  assert.equal(touchesRulePaths(parseNameStatus(toZ('R90\tCLAUDE.md\tdocs/c.md\n'))), true);
  assert.equal(touchesRulePaths([]), false);
});

test('parseAddedLines handles names with spaces (trailing tab) and quoted names', () => {
  const hunk = '@@ -0,0 +1 @@\n+it.skip(1)\n';
  assert.deepEqual(parseAddedLines(`diff --git a/my file.test.ts b/my file.test.ts\n+++ b/my file.test.ts\t\n${hunk}`), [
    { file: 'my file.test.ts', line: 'it.skip(1)' },
  ]);
  assert.deepEqual(parseAddedLines(`diff --git x y\n+++ "b/t\\303\\244b\\"x.test.ts"\n${hunk}`), [
    { file: 't\u00e4b"x.test.ts', line: 'it.skip(1)' },
  ]);
});

test('parseAddedLines fails closed on unparsable headers and binary markers', () => {
  assert.throws(() => parseAddedLines('diff --git a b\n+++ weird\n@@ -0,0 +1 @@\n+x\n'));
  assert.throws(() => parseAddedLines('diff --git a b\nBinary files a/x and b/x differ\n'));
});

// ---- real git path ----
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'check-diff.mjs');
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  });

/** Repo with a base commit of `baseFiles`, then a second commit of `prFiles`. */
function repo(baseFiles, prFiles) {
  const dir = mkdtempSync(join(tmpdir(), 'check-diff-'));
  const write = (files) => {
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), content);
    }
  };
  git(dir, 'init', '-q');
  write(baseFiles);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  const base = git(dir, 'rev-parse', 'HEAD').trim();
  write(prFiles);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'pr');
  return { dir, base };
}

function realCheck(baseFiles, prFiles, t) {
  const { dir, base } = repo(baseFiles, prFiles);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    return checkDiff({ base }, gitDeps);
  } finally {
    process.chdir(cwd);
  }
}

test('real git: NUL byte in a test file does not hide it.skip', (t) => {
  const v = realCheck({ 'a.test.js': 'it("a", () => {})\n' }, { 'a.test.js': 'it.skip("a", () => {})\n\0\n' }, t);
  assert.deepEqual(v, ['a.test.js: adds skipped test (.skip / xit)']);
});

test('real git: .gitattributes -diff does not hide @ts-ignore', (t) => {
  const v = realCheck(
    { 'a.ts': 'const a = 1;\n' },
    { '.gitattributes': 'a.ts -diff\n', 'a.ts': '// @ts-ignore\nconst a: number = "x";\n' },
    t,
  );
  assert.deepEqual(v, ['a.ts: adds @ts-ignore / @ts-nocheck / @ts-expect-error']);
});

test('real git: file name with a space and it.skip is flagged', (t) => {
  const v = realCheck({ 'x.txt': 'x\n' }, { 'my file.test.ts': 'it.skip("a", () => {})\n' }, t);
  assert.deepEqual(v, ['my file.test.ts: adds skipped test (.skip / xit)']);
});

test('real git: deleted test file with a space is flagged', (t) => {
  const { dir, base } = repo({ 'my file.test.ts': 'it("a", () => {})\n' }, { 'other.txt': 'x\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'rm', '-q', 'my file.test.ts');
  git(dir, 'commit', '-qm', 'rm');
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.deepEqual(checkDiff({ base }, gitDeps), ['my file.test.ts: test file deleted']);
  } finally {
    process.chdir(cwd);
  }
});

test('real git: clean change has no violations, CLI exits 0 and writes the output', (t) => {
  const { dir, base } = repo({ 'a.ts': 'const a = 1;\n' }, { 'a.ts': 'const a = 2;\n', 'CLAUDE.md': '# x\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, '.gh-output');
  const env = { ...process.env, BASE_SHA: base, GITHUB_OUTPUT: out };
  const res = execFileSync('node', [CLI], { cwd: dir, env, encoding: 'utf8' });
  assert.match(res, /guardrails: ok/);
  assert.equal(execFileSync('cat', [out], { encoding: 'utf8' }), 'touches-rule-paths=true\n');
});

test('real git: CLI exits 1 on a violation', (t) => {
  const { dir, base } = repo({ 'a.test.js': 'x\n' }, { 'a.test.js': 'it.skip("a")\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => execFileSync('node', [CLI], { cwd: dir, env: { ...process.env, BASE_SHA: base }, stdio: 'pipe' }), {
    status: 1,
  });
});
