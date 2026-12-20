import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main, createControlServer } from './ai.mjs';
import { tempProject, goodModel } from '../lib/testing/fixtures.mjs';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

test('autonomous runs may only read', async () => {
  const { dir, env } = tempProject();
  const auto = { ...env, HARNESS_AUTONOMOUS: '1' };
  assert.equal((await main(['status'], { projectDir: dir, env: auto })).code, 0);
  assert.equal((await main(['assignments'], { projectDir: dir, env: auto })).code, 0);
  for (const argv of [['enable', 'openai'], ['set', 'routing.priority', '"speed"'], ['serve'], ['bench'], ['providers', 'test', 'claude'], ['credentials', 'set', 'openai']]) {
    const r = await main(argv, { projectDir: dir, env: auto });
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.stderr, /only the founder/);
  }
});

test('status, route, enable and set work on the real config', async () => {
  const { dir, env } = tempProject();
  const s = await main(['status'], { projectDir: dir, env });
  assert.match(s.stdout, /billed APIs off \(hard limit: cost is always zero\)/);
  assert.match(s.stdout, /reviewer\s+claude-code:claude\/inherit\s+\/\s+claude-code:claude\/sonnet/);
  const r = JSON.parse((await main(['route', '--agent', 'reviewer', '--file', 'README.md'], { projectDir: dir, env })).stdout);
  assert.equal(r.model, 'sonnet');
  const en = await main(['enable', 'openai'], { projectDir: dir, env });
  assert.match(en.stderr, /not usable/);
  assert.equal((await main(['set', 'routing.priority', 'speed'], { projectDir: dir, env })).code, 1, 'value must be JSON');
  assert.equal((await main(['set', 'routing.priority', '"speed"'], { projectDir: dir, env })).code, 0);
});

test('credentials set stores the key without echoing it', async () => {
  const { dir, env } = tempProject();
  const r = await main(['credentials', 'set', 'openai'], { projectDir: dir, env, stdin: () => 'sk-proj-abcdefghijklmnopqrstuvwxyz\n' });
  assert.equal(r.code, 0);
  assert.ok(!r.stdout.includes('sk-proj'));
  const st = JSON.parse((await main(['providers'], { projectDir: dir, env })).stdout);
  assert.equal(st.find((p) => p.name === 'openai').credential, 'file');
});

test('bench measures the given targets and stores the records', async () => {
  const { dir, env } = tempProject();
  const r = await main(['bench', '--target', 'claude/inherit', '--task', 'structured'], { projectDir: dir, env, contextDeps: { factories: { 'claude-cli': (n) => ({ ...goodModel(n), async generate(req) { return { text: '', toolCalls: [], json: { person: 'Ada Lovelace', year: 1843 }, stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.001, costBasis: 'list-price-equivalent' }, model: req.model, durationMs: 1 }; } }) } } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.summary['claude/inherit'].successRate, 1);
  assert.equal(out.summary['claude/inherit'].costBasis, 'list-price-equivalent');
});

/** @param {any} srv @param {string} p @param {RequestInit & { host?: string }} [init] */
async function call(srv, p, init = {}) {
  const { port } = srv.server.address();
  const headers = { authorization: `Bearer ${srv.token}`, ...init.headers };
  return fetch(`http://127.0.0.1:${port}${p}`, { ...init, headers });
}

test('the web UI: loopback, token, host and origin checks, strict headers, no secrets', async (t) => {
  const { dir, env } = tempProject();
  const srv = createControlServer(dir, { env: { ...env, OPENAI_API_KEY: 'sk-live-secret-value-0123456789' } });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  t.after(() => srv.server.close());
  const page = await call(srv, '/', { headers: { authorization: '' } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'; script-src 'self'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal((await call(srv, '/api/state', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await call(srv, '/api/state', { headers: { origin: 'http://evil.example' } })).status, 403);
  const state = await call(srv, '/api/state');
  assert.equal(state.status, 200);
  const text = await state.text();
  assert.ok(!text.includes('sk-live-secret-value'));
  const bad = await call(srv, '/api/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changes: { 'policy.requireApprovalForDestructive': false } }) });
  assert.equal(bad.status, 400);
  const ok = await call(srv, '/api/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ changes: { 'routing.priority': 'quality' } }) });
  assert.equal((await ok.json()).routing.priority, 'quality');
  const form = await call(srv, '/api/config', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(form.status, 415);
});

test('the web UI rejects a foreign Host header (DNS rebinding)', async (t) => {
  const { dir, env } = tempProject();
  const srv = createControlServer(dir, { env });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  t.after(() => srv.server.close());
  const { port } = srv.server.address();
  const { request } = await import('node:http');
  const status = await new Promise((resolve) => request({ host: '127.0.0.1', port, path: '/api/state', headers: { host: `evil.example:${port}`, authorization: `Bearer ${srv.token}` } }, (res) => { res.resume(); resolve(res.statusCode); }).end());
  assert.equal(status, 421);
});

test('the UI server never starts in autonomous runs', () => {
  const { dir, env } = tempProject();
  assert.throws(() => createControlServer(dir, { env: { ...env, HARNESS_AUTONOMOUS: '1' } }), /never runs in autonomous runs/);
});

test('status --json works without a value; assignments exits 1 when an agent has no valid assignment', async () => {
  const { dir, env } = tempProject();
  const s = await main(['status', '--json'], { projectDir: dir, env });
  assert.equal(s.code, 0);
  assert.equal(JSON.parse(s.stdout).policy.allowBilledApi, false);
  writeFileSync(path.join(dir, '.claude/harness.config.json'), JSON.stringify({ agents: { reviewer: { model: 'no-such-model' } } }));
  const a = await main(['assignments'], { projectDir: dir, env });
  assert.equal(a.code, 1);
  assert.match(a.stderr, /no valid assignment for reviewer/);
  assert.ok(JSON.parse(a.stdout).reviewer.standard.error);
});
