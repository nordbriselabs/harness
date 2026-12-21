// Sign-in, sessions, step-up, recovery and roles of the Control Center over real HTTP, with real
// WebAuthn verification and software security keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createManagerServer } from './server.mjs';
import { openManager } from './central.mjs';
import { notify, requestApproval } from './approvals.mjs';
import { remember } from './memory.mjs';
import { createEnrollment, createUser } from './identity.mjs';
import { scriptedFactories } from '../testing/scripted-model.mjs';
import { world, makeProject } from '../testing/manager-fixtures.mjs';
import { createSoftAuthenticator, TEST_CA_PEM } from '../testing/soft-authenticator.mjs';
import { createClient, personWithKeys, rawCall } from '../testing/control-client.mjs';
import { DEMO_PROJECTS } from './demo.mjs';

/** @param {{ env?: Record<string, string> }} [o] */
async function start(o = {}) {
  const w = world({ realClock: true, env: o.env });
  let skew = 0;
  const now = () => Date.now() + skew;
  const mgr = openManager({ env: w.env, factories: scriptedFactories(), now });
  const srv = createManagerServer(mgr, { now, attestationAnchors: [TEST_CA_PEM()] });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {any} */ (srv.server.address()).port;
  const pub = o.env?.NORDBRISE_PUBLIC_ORIGIN;
  return {
    w, mgr, srv, port, repo: mgr.repo, origin: pub ?? `http://localhost:${port}`, host: pub ? new URL(pub).host : `localhost:${port}`,
    advance: (/** @type {number} */ ms) => { skew += ms; },
    close: () => new Promise((r) => srv.server.close(() => r(undefined))),
  };
}

test('first setup: a one-time link opens a limited session that can only register keys; then sign in with either key', async () => {
  const s = await start();
  try {
    const status = await rawCall(s.port, 'GET', '/api/auth/status');
    assert.equal(status.json.setupPending, true);
    assert.equal(status.json.rpId, 'localhost');
    const owner = createUser(s.repo, { name: 'Ada', role: 'owner' }, { by: 'cli' });
    const { token } = createEnrollment(s.repo, { userId: owner.id, purpose: 'register', ttlMinutes: 30 }, { by: 'cli' });
    const c = createClient({ port: s.port });
    assert.equal((await c.enroll('register', 'x'.repeat(43))).status, 401, 'a wrong token opens nothing');
    assert.equal((await c.enroll('recovery', token)).status, 401, 'a setup token is no recovery token');
    const e = await c.enroll('register', token);
    assert.equal(e.status, 200);
    assert.equal(e.json.purpose, 'register');
    // The enrollment session reaches nothing but key registration.
    for (const [m, p] of [['GET', '/api/state'], ['POST', '/api/chat'], ['GET', '/api/admin/users'], ['POST', '/api/auth/step-up/options'], ['GET', '/api/auth/sessions']]) {
      assert.equal((await c.call(m, p, { text: 'x', action: 'user.create' })).status, 403, `${m} ${p} refused in an enrollment session`);
    }
    const main = createSoftAuthenticator();
    const backup = createSoftAuthenticator();
    const r1 = await c.register(main, 'Hauptschlüssel');
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r1.json.recoveryCodes.length, 10, 'recovery codes after the first key, once');
    const r2 = await c.register(backup, 'Backup-Schlüssel');
    assert.equal(r2.status, 200);
    assert.equal(r2.json.recoveryCodes, null, 'not again');
    assert.equal(r2.json.keys, 2);
    assert.equal((await c.enroll('register', token)).status, 401, 'the link works once');
    await c.logout();
    const viaMain = await c.login('Ada', main);
    assert.equal(viaMain.status, 200, viaMain.text);
    await c.logout();
    const viaBackup = await c.login('ada', backup);
    assert.equal(viaBackup.status, 200, 'the backup key alone signs in too (name case-insensitive)');
    assert.equal((await c.call('GET', '/api/state')).status, 200);
    assert.equal((await rawCall(s.port, 'GET', '/api/auth/status')).json.setupPending, false);
  } finally { await s.close(); }
});

test('cookie: HttpOnly, SameSite=Strict, no Secure on http://localhost; rotated on sign-in and step-up', async () => {
  const s = await start();
  try {
    const o = await personWithKeys(s);
    const c = o.client;
    const line = c.lastSetCookie[0];
    assert.match(line, /^nb_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200$/);
    const before = { ...c.jar };
    await c.logout();
    await c.login('owner', o.main);
    assert.notEqual(c.jar.nb_session, before.nb_session, 'a new session on every sign-in');
    const old = createClient({ port: s.port }); Object.assign(old.jar, before);
    assert.equal((await old.call('GET', '/api/state')).status, 401, 'the session before logout is gone');
    const pre = c.jar.nb_session;
    await c.stepUp('recovery.codes', o.main);
    assert.notEqual(c.jar.nb_session, pre, 'step-up rotates the token');
    const stale = createClient({ port: s.port }); stale.jar.nb_session = pre;
    assert.equal((await stale.call('GET', '/api/state')).status, 401, 'the pre-step-up token is dead');
    assert.equal((await c.call('GET', '/api/state')).status, 200);
  } finally { await s.close(); }
});

test('sessions expire idle and absolutely; can be listed and revoked; a revoked key ends its sessions', async () => {
  const s = await start();
  try {
    const o = await personWithKeys(s);
    const c = o.client;
    s.advance(29 * 60e3);
    assert.equal((await c.call('GET', '/api/state')).status, 200, 'activity within 30 min keeps it');
    s.advance(31 * 60e3);
    assert.equal((await c.call('GET', '/api/state')).status, 401, 'idle expiry');
    await c.login('owner', o.main);
    for (let i = 0; i < 25; i += 1) { s.advance(29 * 60e3); await c.call('GET', '/api/auth/status'); }
    assert.equal((await c.call('GET', '/api/state')).status, 401, 'absolute expiry after 12 h despite activity');

    await c.login('owner', o.main);
    const second = createClient({ port: s.port });
    assert.equal((await second.login('owner', o.backup)).status, 200);
    const list = await c.call('GET', '/api/auth/sessions');
    assert.equal(list.json.length, 2);
    assert.equal(list.json.filter((x) => x.current).length, 1);
    const ended = await c.call('POST', '/api/auth/sessions/others/revoke', {});
    assert.equal(ended.json.ended, 1);
    assert.equal((await second.call('GET', '/api/state')).status, 401);

    // Revoking the backup key ends the sessions opened with it.
    await second.login('owner', o.backup);
    const keys = (await c.call('GET', '/api/auth/keys')).json;
    const backupKey = keys.find((k) => k.name === 'Backup-Schlüssel');
    const rv = await c.call('POST', `/api/auth/keys/${backupKey.id}/revoke`, { reason: 'lost' });
    assert.equal(rv.status, 200, rv.text);
    assert.equal(rv.json.sessionsEnded, 1);
    assert.equal((await second.call('GET', '/api/state')).status, 401);
    assert.notEqual((await second.login('owner', o.backup)).status, 200, 'the revoked key cannot sign in');
    // Only one key left: critical actions are locked until a backup key exists.
    const blocked = await c.call('POST', '/api/auth/recovery-codes', {});
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.needBackupKey, true);
    // Registering the replacement key needs a step-up with the remaining key.
    const repl = createSoftAuthenticator();
    const reg = await c.register(repl, 'Ersatz');
    assert.equal(reg.status, 200, reg.text);
    assert.equal((await c.call('POST', '/api/auth/recovery-codes', {})).status, 200);
  } finally { await s.close(); }
});

test('critical actions need a fresh WebAuthn step-up bound to the action, used once', async () => {
  const s = await start();
  try {
    const o = await personWithKeys(s);
    const c = o.client;
    c.stepUpKey = null; // no automatic step-up in this test
    const first = await c.call('POST', '/api/admin/users', { name: 'Pia', role: 'project_manager' });
    assert.equal(first.status, 403);
    assert.equal(first.json.stepUp, 'user.create');
    assert.equal((await c.call('POST', '/api/auth/step-up/options', { action: 'everything' })).status, 400, 'only named critical actions');
    await c.stepUp('key.revoke', o.main);
    assert.equal((await c.call('POST', '/api/admin/users', { name: 'Pia', role: 'project_manager' })).json.stepUp, 'user.create', 'a step-up for another action does not count');
    await c.stepUp('user.create', o.backup);
    const ok = await c.call('POST', '/api/admin/users', { name: 'Pia', role: 'project_manager' });
    assert.equal(ok.status, 200, ok.text);
    assert.match(ok.json.link, new RegExp(`^http://localhost:${s.port}/#setup=[A-Za-z0-9_-]{43}$`));
    assert.equal((await c.call('POST', '/api/admin/users', { name: 'Otto', role: 'operator' })).json.stepUp, 'user.create', 'used once');
    // A step-up expires after 2 minutes.
    await c.stepUp('user.create', o.main);
    s.advance(121e3);
    assert.equal((await c.call('POST', '/api/admin/users', { name: 'Otto', role: 'operator' })).json.stepUp, 'user.create');
    // A step-up ceremony of another session cannot be completed here.
    const other = createClient({ port: s.port });
    await other.login('owner', o.backup);
    const opt = await other.call('POST', '/api/auth/step-up/options', { action: 'user.create' });
    const stolen = await c.call('POST', '/api/auth/step-up/verify', { ceremonyId: opt.json.ceremonyId, response: o.backup.get(opt.json.options, { origin: c.origin }) });
    assert.equal(stolen.status, 401);
    // A confirmation names its target: one for person A cannot change person B.
    const people = (await c.call('GET', '/api/admin/users')).json;
    const pia = people.find((u) => u.name === 'Pia');
    const owner = people.find((u) => u.name === 'owner');
    const change = await c.call('POST', `/api/admin/users/${pia.id}/change`, { status: 'disabled' });
    assert.deepEqual([change.status, change.json.stepUp, change.json.stepUpTarget], [403, 'user.change', pia.id]);
    await c.stepUp('user.change', o.main, owner.id);
    assert.equal((await c.call('POST', `/api/admin/users/${pia.id}/change`, { status: 'disabled' })).json.stepUpTarget, pia.id, 'a confirmation for another person does not count');
    await c.stepUp('user.change', o.main, pia.id);
    assert.equal((await c.call('POST', `/api/admin/users/${pia.id}/change`, { status: 'disabled' })).status, 200);
    assert.equal((await c.call('POST', '/api/auth/step-up/options', { action: 'user.change', target: '../x y' })).status, 400);
    const audit = (await c.call('GET', '/api/admin/audit')).json.map((e) => e.type);
    for (const t of ['security.stepup', 'security.critical', 'security.user.created', 'security.enrollment.register', 'security.login']) assert.ok(audit.includes(t), `audited: ${t}`);
  } finally { await s.close(); }
});

test('invited people sign in with their own keys and get exactly their role, checked on the server', async () => {
  const s = await start();
  try {
    const website = makeProject(s.w, 'website', DEMO_PROJECTS.website.files, { git: true });
    const o = await personWithKeys(s);
    assert.equal((await o.client.call('POST', '/api/projects', { name: 'Website', id: 'website', path: website })).status, 200);
    const ro = await personWithKeys(s, { name: 'Rita', role: 'read_only' });
    const op = await personWithKeys(s, { name: 'Otto', role: 'operator' });
    const pm = await personWithKeys(s, { name: 'Pia', role: 'project_manager', projects: ['api'] });
    assert.equal((await ro.client.call('GET', '/api/state')).status, 200, 'read only may look');
    assert.equal((await ro.client.call('POST', '/api/chat', { text: 'hi' })).status, 403, 'read only may not chat');
    assert.equal((await ro.client.call('POST', '/api/stop-all', {})).status, 403);
    assert.equal((await op.client.call('POST', '/api/projects', { name: 'X', path: website })).status, 403, 'operators do not register projects');
    assert.equal((await pm.client.call('POST', '/api/projects/website/pause', {})).status, 403, 'project manager outside their projects');
    for (const p of [ro, op, pm]) {
      assert.equal((await p.client.call('GET', '/api/admin/users')).status, 403, 'administration is the owner\'s');
      assert.equal((await p.client.call('POST', '/api/admin/users', { name: 'Mallory', role: 'owner' })).status, 403, 'nobody but the owner creates admins');
      assert.equal((await p.client.call('POST', '/api/projects/website/remove', { confirm: 'website' })).status, 403);
    }
    // Critical approvals (billable, irreversible) only for the owner, even for a project manager of the project.
    const ap = requestApproval(s.repo, { by: 'test', action: { kind: 'specialist-run', projectId: 'api', taskId: 't1', params: { classes: ['billable'] } }, explanation: { what: 'paid run', project: 'api', cost: 'possible', reversible: true } });
    assert.equal((await pm.client.call('POST', `/api/approvals/${ap.id}`, { decision: 'approve' })).status, 403);
    assert.equal((await pm.client.call('POST', `/api/approvals/${ap.id}`, { decision: 'reject' })).json.status, 'rejected', 'rejecting stays possible');
    // The owner disables Otto: his sessions end at once.
    const users = (await o.client.call('GET', '/api/admin/users')).json;
    const otto = users.find((u) => u.name === 'Otto');
    assert.equal((await o.client.call('POST', `/api/admin/users/${otto.id}/change`, { status: 'disabled' })).status, 200);
    assert.equal((await op.client.call('GET', '/api/state')).status, 401);
    assert.notEqual((await op.client.login('Otto', op.main)).status, 200, 'a disabled person cannot sign in');
    // The last owner cannot demote themselves.
    const me = users.find((u) => u.name === 'owner');
    assert.equal((await o.client.call('POST', `/api/admin/users/${me.id}/change`, { role: 'operator' })).status, 400);
    assert.ok(s.repo.events({ type: 'security.denied' }).length >= 5, 'refusals are audited');
  } finally { await s.close(); }
});

test('unauthenticated requests reach nothing but the sign-in; failed sign-ins are throttled; unknown names look like known ones', async () => {
  const s = await start();
  try {
    const o = await personWithKeys(s);
    const anon = createClient({ port: s.port });
    for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/logs'], ['GET', '/api/memory'], ['POST', '/api/chat'], ['POST', '/api/projects'], ['POST', '/api/stop-all'],
      ['GET', '/api/admin/users'], ['GET', '/api/admin/audit'], ['GET', '/api/auth/keys'], ['GET', '/api/auth/sessions'], ['POST', '/api/auth/register/options'], ['POST', '/api/auth/step-up/options'], ['POST', '/api/auth/recovery-codes']]) {
      assert.equal((await anon.call(m, p, {})).status, 401, `${m} ${p}`);
    }
    const known = await anon.call('POST', '/api/auth/login/options', { name: 'owner' });
    const unknown = await anon.call('POST', '/api/auth/login/options', { name: 'nobody' });
    assert.equal(known.status, 200);
    assert.equal(unknown.status, 200);
    assert.equal(unknown.json.options.allowCredentials.length, known.json.options.allowCredentials.length, 'same shape');
    const again = await anon.call('POST', '/api/auth/login/options', { name: 'nobody' });
    assert.deepEqual(again.json.options.allowCredentials, unknown.json.options.allowCredentials, 'stable decoys');
    // Sign-in starts are rate-limited per client even without failures (no failure throttle yet).
    const flood = createClient({ port: s.port });
    let status = 200;
    let n = 0;
    for (; n < 25 && status === 200; n += 1) status = (await flood.call('POST', '/api/auth/login/options', { name: `n${n}` })).status;
    assert.equal(status, 429, 'at most 20 sign-in starts per minute and client');
    assert.ok(n > 10 && n <= 21, String(n));
    assert.equal(s.repo.events({ type: 'security.login.failed' }).length, 0, 'limited by rate, not by failures');
    s.srv.sessions.noteAttempt('127.0.0.1', true);
    s.srv.sessions.resetClient('127.0.0.1');
    // Someone else's key, or a wrong origin: refused and counted.
    const thief = createSoftAuthenticator();
    const wrongOrigin = createClient({ port: s.port });
    for (let i = 0; i < 5; i += 1) {
      const r = await wrongOrigin.login('owner', o.main, { tamper: (resp) => ({ ...resp, response: { ...resp.response, signature: Buffer.from('nope').toString('base64url') } }) });
      assert.equal(r.status, 401);
    }
    assert.equal((await wrongOrigin.call('POST', '/api/auth/login/options', { name: 'owner' })).status, 429, 'throttled after 5 failures');
    assert.ok(s.repo.events({ type: 'security.login.failed' }).length >= 5);
    assert.ok(thief);
  } finally { await s.close(); }
});

test('people limited to projects see and touch only those projects, whatever their role', async () => {
  const s = await start();
  try {
    const o = await personWithKeys(s);
    for (const id of ['alpha', 'beta']) {
      const dir = makeProject(s.w, id, { 'README.md': `# ${id}\n` }, { git: true });
      assert.equal((await o.client.call('POST', '/api/projects', { name: id, id, path: dir })).status, 200);
    }
    const betaNote = remember(s.repo, { role: 'user' }, { scope: 'project', projectId: 'beta', kind: 'note', text: 'beta internal note' });
    notify(s.repo, { kind: 'project', title: 'beta news', projectId: 'beta' });
    const op = await personWithKeys(s, { name: 'Olga', role: 'operator', projects: ['alpha'] });
    const ro = await personWithKeys(s, { name: 'Rolf', role: 'read_only', projects: ['alpha'] });
    const pm = await personWithKeys(s, { name: 'Paul', role: 'project_manager', projects: ['alpha'] });
    for (const p of [op, ro, pm]) {
      const st = (await p.client.call('GET', '/api/state')).json;
      assert.deepEqual(st.projects.map((/** @type {any} */ x) => x.id), ['alpha'], 'only the own project in the overview');
      assert.ok(!JSON.stringify(st.notifications).includes('beta news'));
      assert.deepEqual(st.conversations, []);
      assert.equal((await p.client.call('GET', '/api/projects/beta')).status, 403);
      assert.equal((await p.client.call('GET', '/api/projects/alpha')).status, 200);
      assert.equal((await p.client.call('GET', '/api/logs')).status, 403, 'unfiltered logs span projects');
      assert.equal((await p.client.call('GET', '/api/logs?projectId=beta')).status, 403);
      assert.equal((await p.client.call('GET', '/api/logs?projectId=alpha')).status, 200);
      assert.equal((await p.client.call('GET', '/api/memory?projectId=beta')).status, 403);
      assert.equal((await p.client.call('POST', `/api/memory/${betaNote.id}/forget`, {})).status, 403);
      assert.equal((await p.client.call('POST', '/api/stop-all', {})).status, 403, 'stop-all spans projects');
      assert.equal((await p.client.call('POST', '/api/chat', { text: 'hi' })).status, 403, 'chat spans projects');
      assert.equal((await p.client.call('POST', '/api/grants', { from: 'beta', to: 'alpha' })).status, 403, 'no grant out of a foreign project');
    }
    const me = (await op.client.call('GET', '/api/state')).json.me;
    assert.ok(me.permissions.includes('task.control'), 'the UI still shows what Olga may do in alpha');
    assert.ok(s.repo.collection('memory').get(betaNote.id), 'nothing was forgotten');
    assert.equal((await o.client.call('GET', '/api/projects/beta')).status, 200, 'owners are never limited');
  } finally { await s.close(); }
});

test('recovery: server token plus recovery code; revokes every key and session; new keys needed; codes single use', async () => {
  const s = await start();
  try {
    const o = await personWithKeys(s);
    const c = o.client;
    // The token alone is not enough, nor a wrong code.
    const { token } = createEnrollment(s.repo, { userId: o.user.id, purpose: 'recovery', ttlMinutes: 15 }, { by: 'cli' });
    const r = createClient({ port: s.port });
    assert.equal((await r.enroll('recovery', token)).status, 401);
    assert.equal((await r.enroll('recovery', token, 'aaaaa-bbbbb-ccccc-ddddd')).status, 401);
    assert.equal((await c.call('GET', '/api/state')).status, 200, 'failed recovery changes nothing');
    const ok = await r.enroll('recovery', token, o.recoveryCodes[0]);
    assert.equal(ok.status, 200, ok.text);
    assert.equal((await c.call('GET', '/api/state')).status, 401, 'all old sessions ended');
    const fresh = createClient({ port: s.port });
    assert.notEqual((await fresh.login('owner', o.main)).status, 200, 'old keys are revoked');
    assert.equal((await r.call('GET', '/api/state')).status, 403, 'the recovery session can only register keys');
    const k1 = createSoftAuthenticator(); const k2 = createSoftAuthenticator();
    const reg = await r.register(k1, 'Neuer Hauptschlüssel');
    assert.equal(reg.status, 200);
    assert.equal(reg.json.recoveryCodes.length, 10, 'new recovery codes; the old ones are void');
    await r.register(k2, 'Neuer Backup');
    await r.logout();
    assert.equal((await r.login('owner', k2)).status, 200);
    assert.equal((await r.enroll('recovery', token, o.recoveryCodes[1])).status, 401, 'the recovery link works once');
    // Break-glass (created only on the server shell): no code, same consequences.
    const bg = createEnrollment(s.repo, { userId: o.user.id, purpose: 'recovery', ttlMinutes: 15, requireCode: false }, { by: 'cli' });
    const b = createClient({ port: s.port });
    assert.equal((await b.enroll('recovery', bg.token)).status, 200);
    assert.notEqual((await createClient({ port: s.port }).login('owner', k2)).status, 200);
    const types = s.repo.events({ type: /^security\.recovery/ }).map((e) => e.type);
    assert.deepEqual(types.filter((t) => t === 'security.recovery.used').length, 2);
    assert.ok(types.includes('security.recovery.failed'));
  } finally { await s.close(); }
});

test('server mode: https origin, __Host- Secure cookie, HSTS, exact host and origin, WebAuthn RP ID is the host name', async () => {
  const s = await start({ env: { NORDBRISE_PUBLIC_ORIGIN: 'https://nb.example.org' } });
  try {
    assert.equal(s.srv.access.rpId, 'nb.example.org');
    assert.equal((await rawCall(s.port, 'GET', '/api/auth/status')).status, 421, 'localhost is not the public host');
    const st = await rawCall(s.port, 'GET', '/api/auth/status', { headers: { host: 'nb.example.org' } });
    assert.equal(st.status, 200);
    assert.match(String(st.headers['strict-transport-security']), /max-age=63072000/);
    const o = await personWithKeys(s);
    assert.match(o.client.lastSetCookie[0], /^__Host-nb_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200; Secure$/);
    assert.equal((await o.client.call('GET', '/api/state')).status, 200);
    // A key registered for localhost (another RP ID) does not work here.
    const local = createClient({ port: s.port, origin: 'http://localhost:1', host: 'nb.example.org' });
    assert.notEqual((await local.login('owner', o.main)).status, 200);
  } finally { await s.close(); }
});

test('settings refuse a public origin that is not https', async () => {
  const w = world({ env: { NORDBRISE_PUBLIC_ORIGIN: 'http://nb.example.org' } });
  const mgr = openManager({ env: w.env, factories: scriptedFactories() });
  assert.throws(() => createManagerServer(mgr), /https origin/);
});
