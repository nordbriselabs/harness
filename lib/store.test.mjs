import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openStore, stateDir } from './store.mjs';

const dir = () => path.join(mkdtempSync(path.join(tmpdir(), 'store-')), 'state');

test('stateDir: HARNESS_STATE_DIR wins, else a per-project folder in the home directory', () => {
  assert.equal(stateDir('/x/proj', { HARNESS_STATE_DIR: '/tmp/s' }), '/tmp/s');
  assert.equal(stateDir('/x/my proj', { HOME: '/home/u' }), '/home/u/.nordbrise-harness/my_proj');
});

test('records are redacted deeply before they reach the disk, with private permissions', () => {
  const d = dir();
  const s = openStore(d);
  s.append('audit', { tool: 'run_command', target: 'echo sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123', nested: { list: ['Bearer abcdefghijklmnopqrstuvwxyz012345'] } });
  const raw = readFileSync(path.join(d, 'audit.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /abcdefghijklmnopqrstuvwxyz/);
  assert.match(raw, /\[redacted\]/);
  assert.equal(statSync(path.join(d, 'audit.jsonl')).mode & 0o077, 0, 'no access for group or others');
  assert.equal(statSync(d).mode & 0o077, 0);
  const [r] = s.read('audit');
  assert.equal(r.tool, 'run_command');
  assert.ok(Date.parse(r.ts));
});

test('read skips a torn last line, filters by time and includes the rotated file', () => {
  const d = dir();
  const s = openStore(d);
  s.append('runs', { n: 1 });
  appendFileSync(path.join(d, 'runs.jsonl'), '{"ts":"2026-');
  writeFileSync(path.join(d, 'runs.jsonl.1'), `${JSON.stringify({ ts: '2020-01-01T00:00:00Z', n: 0 })}\n`);
  assert.deepEqual(s.read('runs').map((r) => r.n), [0, 1]);
  assert.deepEqual(s.read('runs', { since: Date.parse('2025-01-01') }).map((r) => r.n), [1]);
});

test('health counts consecutive failures, resets on success and never stores a secret', () => {
  const d = dir();
  const s = openStore(d);
  s.recordHealth('openai', { ok: false, kind: 'auth', message: 'bad key sk-proj-abcdefghijklmnopqrstuvwxyz0123' });
  s.recordHealth('openai', { ok: false, kind: 'timeout', message: 'slow' });
  assert.equal(s.health().openai.consecutiveFailures, 2);
  assert.equal(s.health().openai.state, 'down');
  assert.doesNotMatch(readFileSync(path.join(d, 'health.json'), 'utf8'), /abcdefghijklmnop/);
  s.recordHealth('openai', { ok: true });
  assert.deepEqual([s.health().openai.state, s.health().openai.consecutiveFailures], ['up', 0]);
});
