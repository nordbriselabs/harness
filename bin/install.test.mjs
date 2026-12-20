// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { hookConfig, install, TELEMETRY_ENV } from './install.mjs';

const V1 = '1'.repeat(40);
const V2 = '2'.repeat(40);
/** @type {string[]} */
const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** @param {string} prefix */
function tmp(prefix) {
  const d = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  dirs.push(d);
  return d;
}
/** @param {string} root @param {Record<string, string>} files */
function put(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
}
/** @param {Record<string, string>} [extra] */
function makeHarness(extra = {}) {
  const dir = tmp('harness');
  put(dir, {
    'hooks/guard.mjs': 'guard v1\n', 'hooks/guard.test.mjs': 'test\n', 'hooks/shell.mjs': 'shell\n', 'hooks/notes.txt': 'no\n',
    'bin/gh-read.mjs': 'gh-read\n', 'bin/gh-read.test.mjs': 'test\n', 'bin/install.mjs': 'install\n',
    'agents/planner.md': 'planner\n', 'agents/notes.txt': 'no\n', 'scripts/check-size.mjs': 'size\n', 'scripts/check-size.test.mjs': 'test\n', 'docs/design.md': 'not copied\n',
    ...extra,
  });
  return dir;
}
const read = (/** @type {string} */ root, /** @type {string} */ rel) => readFileSync(path.join(root, rel), 'utf8');
const exists = (/** @type {string} */ root, /** @type {string} */ rel) => existsSync(path.join(root, rel));

describe('install', () => {
  it('copies the files, writes VERSION and a sorted MANIFEST, never test files', () => {
    const harnessDir = makeHarness({ 'skills/orchestrate/SKILL.md': 's\n', 'skills/orchestrate/ref/a.md': 'a\n', 'regeln.md': 'regeln\n' });
    const projectDir = tmp('project');
    const r = install({ harnessDir, projectDir, version: V1 });
    assert.equal(read(projectDir, '.claude/harness/hooks/guard.mjs'), 'guard v1\n');
    assert.equal(read(projectDir, '.claude/harness/hooks/shell.mjs'), 'shell\n');
    assert.equal(read(projectDir, '.claude/harness/bin/gh-read.mjs'), 'gh-read\n');
    assert.equal(read(projectDir, '.claude/agents/planner.md'), 'planner\n');
    assert.equal(read(projectDir, '.claude/skills/orchestrate/SKILL.md'), 's\n');
    assert.equal(read(projectDir, '.claude/skills/orchestrate/ref/a.md'), 'a\n');
    assert.equal(read(projectDir, '.claude/harness/regeln.md'), 'regeln\n');
    assert.equal(read(projectDir, '.claude/harness/scripts/check-size.mjs'), 'size\n');
    assert.equal(read(projectDir, '.claude/harness/VERSION'), `${V1}\n`);
    for (const rel of ['.claude/harness/hooks/guard.test.mjs', '.claude/harness/bin/gh-read.test.mjs', '.claude/harness/hooks/notes.txt',
      '.claude/agents/notes.txt', '.claude/harness/scripts/check-size.test.mjs', 'docs']) assert.equal(exists(projectDir, rel), false, rel);
    const manifest = read(projectDir, '.claude/harness/MANIFEST');
    const lines = manifest.split('\n');
    assert.equal(lines.pop(), '');
    assert.deepEqual(lines, [...lines].sort());
    assert.deepEqual(lines, [
      '.claude/agents/planner.md', '.claude/harness/bin/gh-read.mjs', '.claude/harness/bin/install.mjs', '.claude/harness/hooks/guard.mjs',
      '.claude/harness/hooks/shell.mjs', '.claude/harness/regeln.md', '.claude/harness/scripts/check-size.mjs', '.claude/skills/orchestrate/SKILL.md', '.claude/skills/orchestrate/ref/a.md',
    ]);
    assert.ok(r.written.includes('.claude/harness/VERSION'));
    assert.ok(r.written.includes('.claude/settings.json'));
    assert.deepEqual(r.removed, []);
  });
  it('works without skills and regeln.md', () => {
    const projectDir = tmp('project');
    install({ harnessDir: makeHarness(), projectDir, version: V1 });
    assert.equal(exists(projectDir, '.claude/skills'), false);
    assert.equal(exists(projectDir, '.claude/harness/regeln.md'), false);
  });
  it('merges the hook block into settings.json and keeps other keys and foreign hooks', () => {
    const projectDir = tmp('project');
    const foreign = { matcher: '^Bash$', hooks: [{ type: 'command', command: 'node other.mjs' }] };
    put(projectDir, { '.claude/settings.json': JSON.stringify({ permissions: { allow: ['x'] }, hooks: { PreToolUse: [foreign], Stop: [{ hooks: [] }] } }) });
    install({ harnessDir: makeHarness(), projectDir, version: V1 });
    const s = JSON.parse(read(projectDir, '.claude/settings.json'));
    assert.deepEqual(s.permissions, { allow: ['x'] });
    assert.deepEqual(s.hooks.Stop, [{ hooks: [] }]);
    assert.deepEqual(s.hooks.PreToolUse, [foreign, ...hookConfig().hooks.PreToolUse]);
  });
  it('generates the five matchers with the fail-closed loader as the fixed command', () => {
    const entries = hookConfig().hooks.PreToolUse;
    assert.deepEqual(entries.map((e) => e.matcher),
      ['^(Bash|Monitor)$', '^(Edit|Write|NotebookEdit|MultiEdit)$', '^(WebFetch|WebSearch)$', '^[Mm][Cc][Pp]__', '^(Read|Grep|Glob|LS|NotebookRead)$']);
    for (const e of entries) {
      assert.deepEqual(e.hooks, [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/harness/hooks/guard-entry.mjs"' }]);
    }
  });
  it('vendors lib/ recursively without tests and without lib/testing/', () => {
    const harness = makeHarness({ 'lib/config.mjs': 'c\n', 'lib/config.test.mjs': 't\n', 'lib/providers/openai-compatible.mjs': 'o\n', 'lib/providers/openai-compatible.test.mjs': 't\n', 'lib/testing/http-mock.mjs': 'm\n', 'lib/manager/central.mjs': 'x\n', 'bin/manager.mjs': 'x\n', 'lib/notes.md': 'n\n' });
    const project = tmp('project');
    install({ harnessDir: harness, projectDir: project, version: V1 });
    const manifest = readFileSync(path.join(project, '.claude/harness/MANIFEST'), 'utf8').split('\n').filter((l) => l.includes('/lib/'));
    assert.deepEqual(manifest, ['.claude/harness/lib/config.mjs', '.claude/harness/lib/providers/openai-compatible.mjs']);
    assert.ok(!existsSync(path.join(project, '.claude/harness/bin/manager.mjs')), 'the Central Manager CLI stays in the harness checkout');
  });

  it('copies hooks/guard-entry.mjs', () => {
    const projectDir = tmp('project');
    install({ harnessDir: makeHarness({ 'hooks/guard-entry.mjs': 'entry\n' }), projectDir, version: V1 });
    assert.equal(read(projectDir, '.claude/harness/hooks/guard-entry.mjs'), 'entry\n');
  });
  it('replaces a block with the old guard.mjs target and onFailure by the guard-entry.mjs block', () => {
    const projectDir = tmp('project');
    const cmd = 'node "$CLAUDE_PROJECT_DIR/.claude/harness/hooks/guard.mjs"';
    const old = ['^(Bash|Monitor)$', '^(WebFetch|WebSearch)$'].map((matcher) => ({ matcher, hooks: [{ type: 'command', command: cmd, onFailure: 'block' }] }));
    const mixed = { matcher: '^Bash$', hooks: [{ type: 'command', command: cmd }, { type: 'command', command: 'node other.mjs' }] };
    put(projectDir, { '.claude/settings.json': JSON.stringify({ hooks: { PreToolUse: [...old, mixed] } }) });
    install({ harnessDir: makeHarness(), projectDir, version: V1 });
    const s = JSON.parse(read(projectDir, '.claude/settings.json'));
    assert.deepEqual(s.hooks.PreToolUse, [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'node other.mjs' }] }, ...hookConfig().hooks.PreToolUse]);
    assert.ok(!JSON.stringify(s).includes('onFailure'));
    assert.ok(!JSON.stringify(s).includes('hooks/guard.mjs'));
  });
  it('replaces an old harness block instead of duplicating it', () => {
    const projectDir = tmp('project');
    const old = { matcher: '^Bash$', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/harness/hooks/guard-entry.mjs" --old' }] };
    const foreign = { matcher: '^Bash$', hooks: [{ type: 'command', command: 'node other.mjs' }] };
    put(projectDir, { '.claude/settings.json': JSON.stringify({ hooks: { PreToolUse: [old, foreign] } }) });
    install({ harnessDir: makeHarness(), projectDir, version: V1 });
    install({ harnessDir: makeHarness(), projectDir, version: V1 });
    const s = JSON.parse(read(projectDir, '.claude/settings.json'));
    assert.deepEqual(s.hooks.PreToolUse, [foreign, ...hookConfig().hooks.PreToolUse]);
  });
  it('throws on settings.json that is not valid JSON and leaves it alone', () => {
    const projectDir = tmp('project');
    put(projectDir, { '.claude/settings.json': '{ nope' });
    assert.throws(() => install({ harnessDir: makeHarness(), projectDir, version: V1 }), /settings\.json/);
    assert.equal(read(projectDir, '.claude/settings.json'), '{ nope');
    assert.equal(exists(projectDir, '.claude/harness'), false);
  });
  it('sets the telemetry opt-outs in env, keeps other env keys and overrides a project value', () => {
    const projectDir = tmp('project');
    put(projectDir, { '.claude/settings.json': JSON.stringify({ env: { FOO: 'bar', DO_NOT_TRACK: '0' } }) });
    install({ harnessDir: makeHarness(), projectDir, version: V1 });
    const s = JSON.parse(read(projectDir, '.claude/settings.json'));
    assert.deepEqual(s.env, { FOO: 'bar', ...TELEMETRY_ENV });
    assert.equal(s.env.DO_NOT_TRACK, '1');
    assert.equal(s.env.TURBO_TELEMETRY_DISABLED, '1');
  });
  it('throws on a settings.json of the wrong shape', () => {
    for (const text of ['[]', '{"hooks":[]}', '{"hooks":{"PreToolUse":{}}}', '{"env":[]}']) {
      const projectDir = tmp('project');
      put(projectDir, { '.claude/settings.json': text });
      assert.throws(() => install({ harnessDir: makeHarness(), projectDir, version: V1 }), /settings\.json/, text);
    }
  });
  it('is idempotent: a second run changes nothing', () => {
    const harnessDir = makeHarness();
    const projectDir = tmp('project');
    install({ harnessDir, projectDir, version: V1 });
    const r = install({ harnessDir, projectDir, version: V1 });
    assert.deepEqual(r, { written: [], removed: [] });
  });
  it('updates changed files and VERSION, and reports only what changed', () => {
    const harnessDir = makeHarness();
    const projectDir = tmp('project');
    install({ harnessDir, projectDir, version: V1 });
    put(harnessDir, { 'hooks/guard.mjs': 'guard v2\n' });
    const r = install({ harnessDir, projectDir, version: V2 });
    assert.equal(read(projectDir, '.claude/harness/hooks/guard.mjs'), 'guard v2\n');
    assert.equal(read(projectDir, '.claude/harness/VERSION'), `${V2}\n`);
    assert.deepEqual(r.written.sort(), ['.claude/harness/VERSION', '.claude/harness/hooks/guard.mjs']);
  });
  it('removes files that left the harness and prunes empty directories', () => {
    const harnessDir = makeHarness({ 'skills/old/SKILL.md': 'old\n' });
    const projectDir = tmp('project');
    install({ harnessDir, projectDir, version: V1 });
    put(projectDir, { '.claude/agents/mine.md': 'mine\n' });
    rmSync(path.join(harnessDir, 'skills'), { recursive: true });
    rmSync(path.join(harnessDir, 'agents/planner.md'));
    const r = install({ harnessDir, projectDir, version: V2 });
    assert.deepEqual(r.removed.sort(), ['.claude/agents/planner.md', '.claude/skills/old/SKILL.md']);
    assert.equal(exists(projectDir, '.claude/agents/planner.md'), false);
    assert.equal(exists(projectDir, '.claude/skills'), false);
    assert.equal(read(projectDir, '.claude/agents/mine.md'), 'mine\n');
    assert.equal(exists(projectDir, '.claude/harness/bin/gh-read.mjs'), true);
  });
  it('throws instead of overwriting a foreign file that is not in the MANIFEST, and writes nothing', () => {
    const projectDir = tmp('project');
    put(projectDir, { '.claude/agents/planner.md': 'mine\n' });
    assert.throws(() => install({ harnessDir: makeHarness(), projectDir, version: V1 }), /planner\.md/);
    assert.equal(read(projectDir, '.claude/agents/planner.md'), 'mine\n');
    assert.equal(exists(projectDir, '.claude/harness'), false);
    assert.equal(exists(projectDir, '.claude/settings.json'), false);
  });
  it('treats a file that left the MANIFEST as foreign again', () => {
    const harnessDir = makeHarness();
    const projectDir = tmp('project');
    install({ harnessDir, projectDir, version: V1 });
    writeFileSync(path.join(projectDir, '.claude/harness/MANIFEST'), '.claude/harness/hooks/guard.mjs\n');
    assert.throws(() => install({ harnessDir, projectDir, version: V2 }), /not part of the harness MANIFEST/);
  });
  it('throws on a symlink anywhere in the source', () => {
    for (const [rel, target] of [['agents/evil.md', '/etc/passwd'], ['bin/evil.mjs', '/etc/passwd'], ['skills/s/SKILL.md', '/etc/passwd'], ['skills/linked', '/tmp']]) {
      const harnessDir = makeHarness({ 'skills/s/other.md': 'x\n' });
      mkdirSync(path.dirname(path.join(harnessDir, rel)), { recursive: true });
      symlinkSync(target, path.join(harnessDir, rel));
      const projectDir = tmp('project');
      assert.throws(() => install({ harnessDir, projectDir, version: V1 }), /symlink/, rel);
      assert.equal(exists(projectDir, '.claude'), false);
    }
    const harnessDir = makeHarness();
    symlinkSync('/etc/passwd', path.join(harnessDir, 'regeln.md'));
    assert.throws(() => install({ harnessDir, projectDir: tmp('project'), version: V1 }), /symlink/);
  });
  it('refuses to write through a symlink in the project', () => {
    const projectDir = tmp('project');
    const outside = tmp('outside');
    mkdirSync(path.join(projectDir, '.claude'));
    symlinkSync(outside, path.join(projectDir, '.claude/agents'));
    assert.throws(() => install({ harnessDir: makeHarness(), projectDir, version: V1 }), /symlink/);
    assert.deepEqual(existsSync(path.join(outside, 'planner.md')), false);
  });
  it('refuses a tampered MANIFEST that points outside .claude/ and a bad version', () => {
    const harnessDir = makeHarness();
    const projectDir = tmp('project');
    install({ harnessDir, projectDir, version: V1 });
    put(projectDir, { 'victim.txt': 'keep\n' });
    writeFileSync(path.join(projectDir, '.claude/harness/MANIFEST'), 'victim.txt\n../x\n');
    assert.throws(() => install({ harnessDir, projectDir, version: V2 }), /MANIFEST/);
    assert.equal(read(projectDir, 'victim.txt'), 'keep\n');
    assert.throws(() => install({ harnessDir, projectDir: tmp('project'), version: 'main' }), /version/);
  });
});

describe('install CLI', () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'install.mjs');
  it('installs the real harness into a project with the HEAD sha as version', () => {
    const projectDir = tmp('project');
    const r = spawnSync(process.execPath, [script, projectDir], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(read(projectDir, '.claude/harness/VERSION'), /^[0-9a-f]{40}\n$/);
    assert.equal(exists(projectDir, '.claude/harness/hooks/guard.mjs'), true);
    assert.equal(exists(projectDir, '.claude/harness/hooks/guard.test.mjs'), false);
    assert.equal(exists(projectDir, '.claude/harness/bin/sync.mjs'), true);
  });
  it('exits 2 without exactly one argument', () => {
    assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 2);
  });
});
