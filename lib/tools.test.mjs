import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agentToolNames, createToolbox, fromClaudeTools, isDestructive } from './tools.mjs';

function project() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tools-')));
  mkdirSync(path.join(dir, 'src'));
  mkdirSync(path.join(dir, '.claude'));
  writeFileSync(path.join(dir, 'src/a.mjs'), 'export const a = 1;\n// TODO fix\n');
  writeFileSync(path.join(dir, 'CLAUDE.md'), 'rules\n');
  writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
  writeFileSync(path.join(dir, 'leak.mjs'), 'console.log("key=" + (process.env.OPENAI_API_KEY ?? "none") + " auto=" + process.env.HARNESS_AUTONOMOUS);\n');
  return dir;
}
const guardDeps = (dir) => ({ env: { HOME: '/nonexistent-home', HARNESS_AUTONOMOUS: '1' }, projectDir: dir, currentBranch: () => 'claude/1-x', repo: () => 'o/r' });
const box = (dir, extra = {}) => {
  const audit = [];
  const tb = createToolbox({ projectDir: dir, allowed: ['read_file', 'list_files', 'search', 'write_file', 'edit_file', 'run_command'], guardDeps: guardDeps(dir),
    env: { PATH: process.env.PATH, HOME: '/nonexistent-home', OPENAI_API_KEY: 'sk-test-should-never-reach-commands-123' }, audit: (r) => audit.push(r), ...extra });
  return { tb, audit };
};

test('agentToolNames maps Claude Code frontmatter tools and lets the config only narrow', () => {
  const claude = (tools) => ({ capabilities: null, tools });
  assert.deepEqual(agentToolNames(claude(['Read', 'Grep', 'Glob', 'Bash']), undefined).sort(), ['list_files', 'read_file', 'run_command', 'search']);
  assert.equal(agentToolNames(claude(null), undefined).length, 6, 'no tools line: all tools, like Claude Code');
  assert.deepEqual(agentToolNames(claude(['Read']), ['read_file', 'write_file']), ['read_file'], 'config cannot widen');
  assert.deepEqual(agentToolNames({ capabilities: ['read_file', 'search'], tools: null }, undefined), ['read_file', 'search'], 'neutral capabilities win over the Claude list');
  assert.throws(() => agentToolNames({ capabilities: ['read_file', 'Bash'], tools: null }, undefined), /unknown capabilities: Bash/);
  assert.deepEqual(agentToolNames({ capabilities: [], tools: null }, undefined), [], 'an empty capabilities line grants nothing');
});

test('specs are MCP-shaped and list only granted tools', () => {
  const dir = project();
  const tb = createToolbox({ projectDir: dir, allowed: ['read_file'], guardDeps: guardDeps(dir) });
  assert.deepEqual(tb.specs().map((s) => Object.keys(s)), [['name', 'description', 'inputSchema']]);
});

test('reads stay inside the project and never return secret files', async () => {
  const dir = project();
  const { tb } = box(dir);
  assert.match((await tb.execute('read_file', { path: 'src/a.mjs' })).output, /1\texport const a = 1;/);
  assert.match((await tb.execute('read_file', { path: '../../etc/passwd' })).output, /outside the project/);
  const env = await tb.execute('read_file', { path: '.env' });
  assert.match(env.output, /secrets/);
  assert.equal(env.verdict, 'denied', 'sandbox refusals are audited as denied, not allowed');
  assert.equal((await tb.execute('read_file', { path: '../../etc/passwd' })).verdict, 'denied');
  for (const f of ['master_key', 'master.key', 'restic.pass']) {
    writeFileSync(path.join(dir, f), 'k\n');
    assert.match((await tb.execute('read_file', { path: f })).output, /secrets/, `${f} is never read into a prompt`);
  }
  symlinkSync('/etc', path.join(dir, 'link'));
  assert.match((await tb.execute('read_file', { path: 'link/hostname' })).output, /outside the project/);
  assert.match((await tb.execute('search', { pattern: 'TODO' })).output, /src\/a.mjs:2/);
  assert.match((await tb.execute('list_files', {})).output, /src\/a.mjs/);
});

test('writes go through the guard: rule files and .claude are refused', async () => {
  const dir = project();
  const { tb, audit } = box(dir);
  assert.equal((await tb.execute('write_file', { path: 'src/b.mjs', content: 'x' })).ok, true);
  const rule = await tb.execute('write_file', { path: 'CLAUDE.md', content: 'pwned' });
  assert.equal(rule.verdict, 'denied');
  assert.match(rule.output, /rule file/);
  assert.equal(readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'rules\n');
  assert.equal((await tb.execute('edit_file', { path: '.claude/harness.config.json', old_text: 'a', new_text: 'b' })).verdict, 'denied');
  assert.match((await tb.execute('edit_file', { path: 'src/a.mjs', old_text: 'nope', new_text: 'x' })).output, /exactly once/);
  assert.equal((await tb.execute('edit_file', { path: 'src/a.mjs', old_text: 'a = 1', new_text: 'a = 2' })).ok, true);
  assert.ok(audit.some((r) => r.tool === 'write_file' && r.verdict === 'denied' && r.target === 'CLAUDE.md'));
});

test('commands go through the guard allowlist and never see provider keys', async () => {
  const dir = project();
  const { tb } = box(dir);
  const curl = await tb.execute('run_command', { command: 'curl https://example.com' });
  assert.equal(curl.verdict, 'denied');
  assert.match(curl.output, /allowlist/);
  const leak = await tb.execute('run_command', { command: 'node leak.mjs' });
  assert.equal(leak.ok, true, leak.output);
  assert.match(leak.output, /key=none auto=1/);
  assert.equal((await tb.execute('run_command', { command: 'git push --force origin main' })).verdict, 'denied');
});

test('destructive commands need approval; autonomous runs cannot give it', async () => {
  assert.ok(isDestructive('rm -rf src') && isDestructive('git reset --hard HEAD') && !isDestructive('rm src/x.mjs'));
  const dir = project();
  const r = await box(dir).tb.execute('run_command', { command: 'rm -rf src' });
  assert.equal(r.verdict, 'denied');
  assert.match(r.output, /human approval/);
  const asked = [];
  const { tb } = box(dir, { approve: async (q) => { asked.push(q.command); return false; } });
  assert.equal((await tb.execute('run_command', { command: 'rm -rf src' })).ok, false);
  assert.deepEqual(asked, ['rm -rf src']);
});

test('destructive patterns cover the usual spellings and leave everyday commands alone', () => {
  for (const c of ['rm -rf src', 'rm -r -f src', 'rm -fr src', 'rm -v -R src', 'rm --recursive src', 'git reset --hard HEAD', 'git clean --force',
    'git clean -n -fd', 'git checkout .', 'git checkout -f main', 'git checkout -- src', 'git branch -D x', 'git branch --delete --force x',
    'git push origin +main', 'git push -f origin x', 'git push --mirror', 'git push origin --delete x', 'git push origin :x', 'git update-ref -d HEAD',
    'git reflog expire --all', 'git gc --prune=now', 'find . -name x -delete', 'find . -exec rm {} ;', 'ls | xargs rm', 'ls | xargs -0 rm', 'shred f', 'dd if=a of=b', 'chmod -R 777 .']) {
    assert.ok(isDestructive(c), c);
  }
  for (const c of ['rm build.log && grep -rn foo src', 'rm out.txt && ls -lR', 'git checkout claude/1-x && npm test -- .', 'git ls-files | xargs grep -l rm',
    'rm src/x.mjs', 'npm test', 'git status', 'git checkout -b claude/1-x', 'git push -u origin claude/1-x', 'find . -name "*.mjs"', 'git branch -d merged']) {
    assert.ok(!isDestructive(c), c);
  }
});

test('approval: only a literal true from an approver runs a destructive command; everything else is refused and audited', async () => {
  const cases = [['no approver', undefined, 'unavailable'], ['approve: null', null, 'unavailable'], ['returns false', async () => false, 'refused'],
    ['returns "yes"', async () => 'yes', 'refused'], ['returns 1', async () => 1, 'refused'], ['returns {}', async () => ({}), 'refused'],
    ['returns undefined', async () => undefined, 'refused'], ['throws', async () => { throw new Error('ui closed'); }, 'error'], ['not a function', true, 'unavailable']];
  for (const [label, approve, approval] of cases) {
    const dir = project();
    const { tb, audit } = box(dir, approve === undefined ? {} : { approve });
    const r = await tb.execute('run_command', { command: 'rm -rf src' });
    assert.deepEqual([r.ok, r.verdict], [false, 'denied'], label);
    assert.ok(existsSync(path.join(dir, 'src/a.mjs')), `${label}: nothing deleted`);
    assert.equal(audit.at(-1).approval, approval, label);
    assert.equal(audit.at(-1).verdict, 'denied', label);
  }
  const dir = project();
  const { tb, audit } = box(dir, { approve: async () => true });
  const r = await tb.execute('run_command', { command: 'rm -rf src' });
  assert.deepEqual([r.ok, r.verdict, audit.at(-1).approval], [true, 'allowed', 'granted']);
  assert.ok(!existsSync(path.join(dir, 'src')), 'approved: it ran');
});

test('approval never lifts the guard: forbidden destructive actions stay blocked with approve returning true', async () => {
  const dir = project();
  const asked = [];
  const { tb, audit } = box(dir, { approve: async (q) => { asked.push(q.command); return true; } });
  for (const c of ['rm -rf .claude', 'rm -rf CLAUDE.md', 'git push --force origin claude/1-x', 'git push origin +claude/1-x', 'git reset --hard HEAD',
    'git clean -fdx', 'find . -delete', 'ls | xargs rm', 'git checkout .', 'dd if=/dev/zero of=x']) {
    const r = await tb.execute('run_command', { command: c });
    assert.deepEqual([r.ok, r.verdict], [false, 'denied'], c);
    assert.match(r.output, /Blocked by the harness guard/, c);
    assert.equal(audit.at(-1).approval, 'granted', `${c}: approved, and still blocked`);
  }
  assert.equal(asked.length, 10);
  assert.ok(existsSync(path.join(dir, '.claude')) && existsSync(path.join(dir, 'CLAUDE.md')));
});

test('ungranted tools, bad arguments, output cap and redaction', async () => {
  const dir = project();
  const tb = createToolbox({ projectDir: dir, allowed: ['read_file'], guardDeps: guardDeps(dir), maxOutput: 50 });
  assert.match((await tb.execute('write_file', { path: 'x', content: 'y' })).output, /not granted/);
  assert.match((await tb.execute('read_file', { path: 1 })).output, /must be string/);
  assert.match((await tb.execute('read_file', { path: 'src/a.mjs', extra: 1 })).output, /unknown argument/);
  writeFileSync(path.join(dir, 'big.txt'), `token: ghp_${'a'.repeat(30)}\n${'x'.repeat(500)}`);
  const big = await tb.execute('read_file', { path: 'big.txt' });
  assert.match(big.output, /more characters cut/);
  assert.ok(!big.output.includes('ghp_aaaa'));
});

test('a dangling symlink cannot carry a write outside the project', async () => {
  const dir = project();
  const outside = mkdtempSync(path.join(tmpdir(), 'outside-'));
  symlinkSync(path.join(outside, 'pwned.txt'), path.join(dir, 'src', 'link'));
  const { tb } = box(dir);
  const r = await tb.execute('write_file', { path: 'src/link', content: 'x' });
  assert.equal(r.ok, false);
  assert.match(r.output, /dangling symlink/);
  assert.equal(existsSync(path.join(outside, 'pwned.txt')), false);
});

test('search refuses patterns that backtrack catastrophically', async () => {
  const { tb } = box(project());
  assert.match((await tb.execute('search', { pattern: '(a+)+$' })).output, /nested quantifiers/);
  assert.match((await tb.execute('search', { pattern: 'x'.repeat(301) })).output, /too long/);
  assert.match((await tb.execute('search', { pattern: 'TODO' })).output, /src\/a.mjs/);
});

test('every harness agent declares neutral capabilities that grant exactly what its Claude Code tools grant', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { parseAgent } = await import('./runtime.mjs');
  const dir = new URL('../agents/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.md'))) {
    const a = parseAgent(readFileSync(new URL(f, dir), 'utf8'));
    assert.ok(a.capabilities, `${f}: no capabilities line`);
    assert.deepEqual([...a.capabilities].sort(), fromClaudeTools(a.tools).sort(), `${f}: capabilities and tools must grant the same`);
  }
});

test('quoting does not hide a destructive command, and very long commands need approval', () => {
  for (const c of ['rm "-rf" src', "rm '-rf' src", "r''m -rf src", '"rm" -rf src', 'git stash "drop"', 'git "stash" drop', "git 'restore' src", 'npm test; rm "-rf" src', 'ls | xargs -n 1 rm']) {
    assert.ok(isDestructive(c), c);
  }
  assert.ok(isDestructive(`npm test ${'x'.repeat(20_000)}`));
  const t0 = Date.now();
  isDestructive('rm '.repeat(5_000));
  assert.ok(Date.now() - t0 < 2_000, 'no long regex run below the cap');
});
