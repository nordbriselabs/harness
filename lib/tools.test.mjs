import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agentToolNames, createToolbox, isDestructive } from './tools.mjs';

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
  assert.deepEqual(agentToolNames(['Read', 'Grep', 'Glob', 'Bash'], undefined).sort(), ['list_files', 'read_file', 'run_command', 'search']);
  assert.equal(agentToolNames(null, undefined).length, 6, 'no tools line: all tools, like Claude Code');
  assert.deepEqual(agentToolNames(['Read'], ['read_file', 'write_file']), ['read_file'], 'config cannot widen');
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
