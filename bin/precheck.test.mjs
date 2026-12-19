// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { guardrailsInputs, main } from './precheck.mjs';

const SCRIPT = fileURLToPath(new URL('./precheck.mjs', import.meta.url));

describe('guardrailsInputs', () => {
  it('reads migrations-path and migrations-mutable from the with block', () => {
    const ci = "jobs:\n  guardrails:\n    uses: nordbriselabs/harness/.github/workflows/guardrails.yml@main\n    with:\n      migrations-path: packages/home-core/drizzle/\n      migrations-mutable: 'meta/_journal.json' # drizzle\n";
    assert.deepEqual(guardrailsInputs(ci), { migrationsPath: 'packages/home-core/drizzle/', migrationsMutable: 'meta/_journal.json' });
  });
  it('gives nothing when the project has no migrations', () => {
    assert.deepEqual(guardrailsInputs('jobs:\n  guardrails:\n    uses: x\n'), {});
  });
});

describe('main', () => {
  it('passes the CI inputs and origin/main to the diff check and prints ok', () => {
    /** @type {any} */
    let seen;
    const r = main({ readCi: () => 'with:\n  migrations-path: db/migrations/\n', check: (opts) => { seen = opts; return []; }, deps: /** @type {any} */ ({}) });
    assert.deepEqual(r, { code: 0, stdout: 'ok\n', stderr: '' });
    assert.deepEqual(seen, { base: 'origin/main', migrationsPath: 'db/migrations/' });
  });
  it('prints violations and exits 1', () => {
    const r = main({ readCi: () => null, check: () => ['a_test.go: adds skipped Go test (t.Skip)'], deps: /** @type {any} */ ({}) });
    assert.equal(r.code, 1);
    assert.equal(r.stdout, 'a_test.go: adds skipped Go test (t.Skip)\n');
  });
  it('turns errors into exit 2 with one line', () => {
    const r = main({ readCi: () => null, check: () => { throw new Error('git failed\nmore'); }, deps: /** @type {any} */ ({}) });
    assert.deepEqual(r, { code: 2, stdout: '', stderr: 'precheck: git failed\n' });
  });
  it('catches a skipped test in a real repo before the push', () => {
    const dir = mkdtempSync(join(tmpdir(), 'precheck-'));
    const git = (...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    writeFileSync(join(dir, 'a.test.js'), "it('x', () => {});\n");
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('switch', '-q', '-c', 'claude/1-x');
    writeFileSync(join(dir, 'a.test.js'), "it.skip('x', () => {});\n");
    git('commit', '-q', '-am', 'skip');
    const bad = spawnSync('node', [SCRIPT], { cwd: dir, encoding: 'utf8' });
    assert.equal(bad.status, 1, bad.stderr);
    assert.match(bad.stdout, /a\.test\.js: adds skipped test/);
    writeFileSync(join(dir, 'a.test.js'), "it('x', () => { expect(1).toBe(1); });\n");
    git('commit', '-q', '-am', 'fix');
    const ok = spawnSync('node', [SCRIPT], { cwd: dir, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(ok.stdout, 'ok\n');
  });
  it('refuses arguments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'precheck-'));
    mkdirSync(join(dir, 'x'));
    const r = spawnSync('node', [SCRIPT, '--base', 'x'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 2);
  });
});
