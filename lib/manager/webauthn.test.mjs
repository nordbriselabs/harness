// WebAuthn ceremonies (webauthn.mjs) and the identity records behind them (identity.mjs), with
// the real verification of the vendored @simplewebauthn/server and software security keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { world } from '../testing/manager-fixtures.mjs';
import { createSoftAuthenticator, TEST_CA_PEM } from '../testing/soft-authenticator.mjs';
import { createWebAuthn } from './webauthn.mjs';
import {
  activeCredentials, addCredential, can, changeUser, consumeEnrollment, createEnrollment, createUser, newRecoveryCodes, peekEnrollment,
  publicCredential, publicUser, recoverUser, recoveryCodesLeft, revokeCredential, useRecoveryCode,
} from './identity.mjs';

const ORIGIN = 'https://nb.example.org';
const RP = 'nb.example.org';

function setup(opts = {}) {
  const w = world();
  const wa = createWebAuthn({ repo: w.repo, rpId: RP, origins: [ORIGIN], now: w.clock.now, trustAnchors: [TEST_CA_PEM()], ...opts });
  const user = createUser(w.repo, { name: 'Ada', role: 'owner' }, { by: 'test' });
  return { w, wa, user, repo: w.repo };
}

/** Registers a key and stores it. */
async function enroll(t, key, name, ctx = { origin: ORIGIN }) {
  const { ceremonyId, options } = await t.wa.registrationOptions({ user: t.user, purpose: 'register' });
  const r = await t.wa.verifyRegistration({ ceremonyId, purpose: 'register', response: key.create(options, ctx) });
  return addCredential(t.repo, t.user.id, { name, ...r.credential }, { by: 'test' });
}

/** A sign-in attempt; returns the result or the error. */
async function signIn(t, key, ctx = { origin: ORIGIN }, tamper = (x) => x) {
  const { ceremonyId, options } = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' });
  try { return await t.wa.verifyAuthentication({ ceremonyId, purpose: 'login', response: tamper(key.get(options, ctx)) }); } catch (e) { return e; }
}

test('the vendored WebAuthn bundle matches its manifest (integrity)', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'vendor');
  const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const sum = createHash('sha256').update(readFileSync(path.join(dir, 'simplewebauthn-server.mjs'))).digest('hex');
  assert.equal(sum, manifest.sha256);
  assert.equal(manifest.bundle, 'simplewebauthn-server.mjs');
  assert.ok(manifest.packages.some((p) => p.name === '@simplewebauthn/server'));
  for (const p of manifest.packages) assert.match(p.license, /^(MIT|BSD-3-Clause|0BSD|Apache-2\.0|ISC)$/, `${p.name}: license`);
});

test('two keys (main and backup) register separately and each signs in on its own', async () => {
  const t = setup();
  const main = createSoftAuthenticator();
  const backup = createSoftAuthenticator();
  const k1 = await enroll(t, main, 'Hauptschlüssel');
  const k2 = await enroll(t, backup, 'Backup-Schlüssel');
  assert.notEqual(k1.credentialIdHex, k2.credentialIdHex);
  assert.equal(activeCredentials(t.repo, t.user.id).length, 2);
  // The capabilities are what the authenticator reported, checked at registration.
  assert.equal(k1.capabilities.userVerified, true);
  assert.equal(k1.capabilities.deviceType, 'singleDevice');
  assert.equal(k1.capabilities.backedUp, false);
  assert.equal(k1.capabilities.fmt, 'packed');
  assert.equal(k1.capabilities.counterSupported, true);
  assert.ok(!('publicKeyHex' in publicCredential(k1)), 'the UI never gets the public key');
  const a = await signIn(t, main);
  assert.equal(a.keyId, k1.id);
  const b = await signIn(t, backup);
  assert.equal(b.keyId, k2.id);
  const stored = t.repo.collection('credentials').get(k1.id);
  assert.ok(stored.lastUsedAt, 'last use is recorded');
  assert.equal(stored.counter, 2);
});

test('a key registered once cannot be registered twice; registration excludes known keys', async () => {
  const t = setup();
  const main = createSoftAuthenticator();
  const k1 = await enroll(t, main, 'Hauptschlüssel');
  const { options } = await t.wa.registrationOptions({ user: t.user, purpose: 'register' });
  assert.deepEqual(options.excludeCredentials.map((c) => Buffer.from(c.id, 'base64url').toString('hex')), [k1.credentialIdHex]);
  assert.equal(options.authenticatorSelection.userVerification, 'required');
  assert.throws(() => addCredential(t.repo, t.user.id, { name: 'x', credentialIdHex: k1.credentialIdHex, publicKeyHex: k1.publicKeyHex, counter: 0, transports: [], capabilities: {} }, { by: 'test' }), /already registered/);
});

test('wrong origin and wrong RP ID are refused (phishing resistance)', async () => {
  const t = setup();
  const key = createSoftAuthenticator();
  const { ceremonyId, options } = await t.wa.registrationOptions({ user: t.user, purpose: 'register' });
  await assert.rejects(t.wa.verifyRegistration({ ceremonyId, purpose: 'register', response: key.create(options, { origin: 'https://nb.example.org.evil.example' }) }), /origin/i);
  const o2 = await t.wa.registrationOptions({ user: t.user, purpose: 'register' });
  await assert.rejects(t.wa.verifyRegistration({ ceremonyId: o2.ceremonyId, purpose: 'register', response: key.create(o2.options, { origin: ORIGIN, rpId: 'evil.example' }) }), /RP ID/i);
  await enroll(t, key, 'Hauptschlüssel');
  const phished = await signIn(t, key, { origin: 'https://login-nb.example.net' });
  assert.ok(phished instanceof Error && /origin/i.test(phished.message), String(phished));
  const otherRp = await signIn(t, key, { origin: ORIGIN, rpId: 'example.org' });
  assert.ok(otherRp instanceof Error && /RP ID/i.test(otherRp.message), String(otherRp));
  assert.ok(!(await signIn(t, key) instanceof Error), 'the right origin still works');
});

test('challenges are single use and bound: invalid, reused, foreign, expired and replayed responses fail', async () => {
  const t = setup();
  const key = createSoftAuthenticator();
  await enroll(t, key, 'Hauptschlüssel');
  // A response to another challenge.
  const a = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' });
  const b = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' });
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: a.ceremonyId, purpose: 'login', response: key.get(b.options, { origin: ORIGIN }) }), /challenge/i);
  // That ceremony is gone even though it failed.
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: a.ceremonyId, purpose: 'login', response: key.get(a.options, { origin: ORIGIN }) }), /unknown, used or expired/);
  // Replay of a valid assertion: the ceremony was consumed by the first use.
  const c = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' });
  const resp = key.get(c.options, { origin: ORIGIN });
  await t.wa.verifyAuthentication({ ceremonyId: c.ceremonyId, purpose: 'login', response: resp });
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: c.ceremonyId, purpose: 'login', response: resp }), /unknown, used or expired/);
  // Replay of an old assertion into a new ceremony: the challenge does not match.
  const d = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' });
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: d.ceremonyId, purpose: 'login', response: resp }), /challenge/i);
  // A ceremony of another purpose (a login can never be used as a step-up).
  const e = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' });
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: e.ceremonyId, purpose: 'stepup', response: key.get(e.options, { origin: ORIGIN }) }), /unknown, used or expired/);
  // Bound to the session that asked.
  const f = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'stepup', sessionId: 's1' });
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: f.ceremonyId, purpose: 'stepup', response: key.get(f.options, { origin: ORIGIN }), sessionId: 's2' }), /another session/);
  // Expired after 2 minutes.
  const g = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' });
  t.w.clock.advance(121e3);
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: g.ceremonyId, purpose: 'login', response: key.get(g.options, { origin: ORIGIN }) }), /unknown, used or expired/);
  assert.equal(t.wa.openCeremonies, 0);
});

test('a signature counter that does not increase (cloned key) is refused', async () => {
  const t = setup();
  const key = createSoftAuthenticator();
  await enroll(t, key, 'Hauptschlüssel');
  assert.ok(!(await signIn(t, key) instanceof Error));
  const cloned = await signIn(t, key, { origin: ORIGIN, keepCounter: true });
  assert.ok(cloned instanceof Error && /counter/i.test(cloned.message), String(cloned));
});

test('a tampered signature or authenticator data is refused', async () => {
  const t = setup();
  const key = createSoftAuthenticator();
  await enroll(t, key, 'Hauptschlüssel');
  const flip = (s) => { const b = Buffer.from(s, 'base64url'); b[b.length - 5] ^= 1; return b.toString('base64url'); };
  const badSig = await signIn(t, key, { origin: ORIGIN }, (r) => ({ ...r, response: { ...r.response, signature: flip(r.response.signature) } }));
  assert.ok(badSig instanceof Error, 'bad signature');
  const badData = await signIn(t, key, { origin: ORIGIN }, (r) => ({ ...r, response: { ...r.response, authenticatorData: flip(r.response.authenticatorData) } }));
  assert.ok(badData instanceof Error, 'changed counter or flags break the signature');
});

test('user verification (PIN) is required at registration and at sign-in', async () => {
  const t = setup();
  const noPin = createSoftAuthenticator({ uv: false });
  const { ceremonyId, options } = await t.wa.registrationOptions({ user: t.user, purpose: 'register' });
  await assert.rejects(t.wa.verifyRegistration({ ceremonyId, purpose: 'register', response: noPin.create(options, { origin: ORIGIN }) }), /verif/i);
  const key = createSoftAuthenticator();
  await enroll(t, key, 'Hauptschlüssel');
  key.state.uv = false; // e.g. a touch without PIN
  const r = await signIn(t, key);
  assert.ok(r instanceof Error && /verif/i.test(r.message), String(r));
});

test('synced passkeys are refused unless the policy allows them; "none" attestation only with policy "any"', async () => {
  const t = setup();
  const synced = createSoftAuthenticator({ backupEligible: true, backedUp: true });
  const { ceremonyId, options } = await t.wa.registrationOptions({ user: t.user, purpose: 'register' });
  await assert.rejects(t.wa.verifyRegistration({ ceremonyId, purpose: 'register', response: synced.create(options, { origin: ORIGIN }) }), /synced passkeys are not accepted/);
  const lax = setup({ requireDeviceBound: false });
  const k = await enroll(lax, createSoftAuthenticator({ backupEligible: true, backedUp: true }), 'Passkey');
  assert.equal(k.capabilities.deviceType, 'multiDevice');
  const n2 = await t.wa.registrationOptions({ user: t.user, purpose: 'register' });
  await assert.rejects(t.wa.verifyRegistration({ ceremonyId: n2.ceremonyId, purpose: 'register', response: createSoftAuthenticator({ fmt: 'none' }).create(n2.options, { origin: ORIGIN }) }), /no hardware attestation/);
  const any = setup({ attestationPolicy: 'any' });
  const none = await enroll(any, createSoftAuthenticator({ fmt: 'none' }), 'ohne Attestierung');
  assert.equal(none.capabilities.fmt, 'none');
  assert.equal(none.capabilities.attestation, 'none');
  // A key without a signature counter (some authenticators report 0 always) still works.
  const zero = createSoftAuthenticator({ counterStep: 0 });
  const kz = await enroll(t, zero, 'ohne Zähler');
  assert.equal(kz.capabilities.counterSupported, false);
  assert.ok(!(await signIn(t, zero) instanceof Error));
});

test('a revoked key cannot sign in, the other one still can; the last key cannot be revoked alone', async () => {
  const t = setup();
  const main = createSoftAuthenticator();
  const backup = createSoftAuthenticator();
  const k1 = await enroll(t, main, 'Hauptschlüssel');
  const k2 = await enroll(t, backup, 'Backup-Schlüssel');
  // A ceremony opened before the revocation does not survive it either.
  const pending = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' });
  revokeCredential(t.repo, k1.id, { by: 'test', reason: 'lost' });
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: pending.ceremonyId, purpose: 'login', response: main.get(pending.options, { origin: ORIGIN, credentialId: main.ids[0] }) }), /revoked/);
  const opts = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' });
  assert.equal(opts.options.allowCredentials.length, 1, 'only active keys are offered');
  assert.ok(!(await signIn(t, backup) instanceof Error));
  assert.throws(() => revokeCredential(t.repo, k2.id, { by: 'test' }), /last active key/);
  assert.equal(t.repo.events({ type: 'security.key.revoked' }).length, 1);
});

test('a backup key can be tested on its own; the test is recorded', async () => {
  const t = setup();
  const main = createSoftAuthenticator();
  const backup = createSoftAuthenticator();
  await enroll(t, main, 'Hauptschlüssel');
  const k2 = await enroll(t, backup, 'Backup-Schlüssel');
  const o = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'keytest', credentialId: k2.id });
  assert.equal(o.options.allowCredentials.length, 1);
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: o.ceremonyId, purpose: 'keytest', response: main.get(o.options, { origin: ORIGIN, credentialId: main.ids[0] }), test: true }), /not registered|someone else/);
  const o2 = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'keytest', credentialId: k2.id });
  await t.wa.verifyAuthentication({ ceremonyId: o2.ceremonyId, purpose: 'keytest', response: backup.get(o2.options, { origin: ORIGIN }), test: true });
  assert.ok(t.repo.collection('credentials').get(k2.id).lastTestedAt);
});

test('another person\'s key cannot sign in as me; unknown names get decoy options that never work', async () => {
  const t = setup();
  const mine = createSoftAuthenticator();
  await enroll(t, mine, 'meiner');
  const eve = createUser(t.repo, { name: 'Eve', role: 'read_only' }, { by: 'test' });
  const eveKey = createSoftAuthenticator();
  const eo = await t.wa.registrationOptions({ user: eve, purpose: 'register' });
  const er = await t.wa.verifyRegistration({ ceremonyId: eo.ceremonyId, purpose: 'register', response: eveKey.create(eo.options, { origin: ORIGIN }) });
  addCredential(t.repo, eve.id, { name: 'eve', ...er.credential }, { by: 'test' });
  const o = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' });
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: o.ceremonyId, purpose: 'login', response: eveKey.get({ ...o.options, allowCredentials: [{ id: eveKey.ids[0] }] }, { origin: ORIGIN }) }), /someone else/);
  const decoy = await t.wa.authenticationOptions({ userId: null, purpose: 'login', decoyIds: ['AAAA', 'BBBB'] });
  assert.equal(decoy.options.allowCredentials.length, 2);
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: decoy.ceremonyId, purpose: 'login', response: mine.get({ ...decoy.options, allowCredentials: [{ id: mine.ids[0] }] }, { origin: ORIGIN }) }), /someone else|not registered/);
});

test('roles are checked server-side; the last owner cannot be demoted; project managers stay in their projects', () => {
  const t = setup();
  const pm = createUser(t.repo, { name: 'Pia', role: 'project_manager', projects: ['api'] }, { by: 'test' });
  const op = createUser(t.repo, { name: 'Otto', role: 'operator' }, { by: 'test' });
  const ro = createUser(t.repo, { name: 'Rita', role: 'read_only' }, { by: 'test' });
  assert.equal(can(t.user, 'admin'), true);
  assert.equal(can(pm, 'approval.decide', 'api'), true);
  assert.equal(can(pm, 'approval.decide', 'website'), false);
  assert.equal(can(pm, 'admin'), false);
  assert.equal(can(op, 'chat'), true);
  assert.equal(can(op, 'approval.decide'), false);
  assert.equal(can(ro, 'view'), true);
  assert.equal(can(ro, 'chat'), false);
  assert.equal(can({ ...t.user, status: 'disabled' }, 'view'), false);
  assert.throws(() => changeUser(t.repo, t.user.id, { role: 'operator' }, { by: 'test' }), /last active owner/);
  assert.throws(() => changeUser(t.repo, t.user.id, { status: 'disabled' }, { by: 'test' }), /last active owner/);
  assert.throws(() => createUser(t.repo, { name: 'ada', role: 'owner' }, { by: 'test' }), /exists/);
  assert.throws(() => createUser(t.repo, { name: 'X', role: 'root' }, { by: 'test' }), /role must be/);
  assert.ok(!('handle' in publicUser(t.user)) && !('recoveryCodes' in publicUser(t.user)));
});

test('one-time tokens: hashed, single use, expiring, one open per purpose', () => {
  const t = setup();
  const { token, enrollment } = createEnrollment(t.repo, { userId: t.user.id, purpose: 'register', ttlMinutes: 30 }, { by: 'test' });
  assert.ok(!JSON.stringify(t.repo.collection('enrollments').get(enrollment.id)).includes(token), 'only the hash is stored');
  assert.equal(peekEnrollment(t.repo, token, 'recovery'), null, 'bound to its purpose');
  assert.equal(peekEnrollment(t.repo, token, 'register')?.id, enrollment.id);
  const second = createEnrollment(t.repo, { userId: t.user.id, purpose: 'register', ttlMinutes: 30 }, { by: 'test' });
  assert.equal(peekEnrollment(t.repo, token, 'register'), null, 'a new token replaces the old');
  assert.equal(consumeEnrollment(t.repo, second.enrollment.id), true);
  assert.equal(consumeEnrollment(t.repo, second.enrollment.id), false, 'single use');
  assert.equal(peekEnrollment(t.repo, second.token, 'register'), null);
  const third = createEnrollment(t.repo, { userId: t.user.id, purpose: 'recovery', ttlMinutes: 15 }, { by: 'test' });
  assert.equal(third.enrollment.requireCode, true, 'recovery needs a code by default');
  t.w.clock.advance(16 * 60e3);
  assert.equal(peekEnrollment(t.repo, third.token, 'recovery'), null, 'expired');
});

test('recovery codes: shown once, hashed, single use; recovery revokes every key and code', async () => {
  const t = setup();
  const codes = newRecoveryCodes(t.repo, t.user.id, { by: 'test' });
  assert.equal(codes.length, 10);
  assert.ok(codes.every((c) => /^[a-z2-9]{5}-[a-z2-9]{5}-[a-z2-9]{5}-[a-z2-9]{5}$/.test(c)));
  const stored = JSON.stringify(t.repo.collection('users').get(t.user.id));
  assert.ok(!codes.some((c) => stored.includes(c)), 'only hashes are stored');
  assert.equal(useRecoveryCode(t.repo, t.user.id, 'wrong-wrong-wrong-wrong'), false);
  assert.equal(useRecoveryCode(t.repo, t.user.id, codes[3].toUpperCase().replace(/-/g, ' ')), true, 'case and separators do not matter');
  assert.equal(useRecoveryCode(t.repo, t.user.id, codes[3]), false, 'single use');
  assert.equal(recoveryCodesLeft(t.repo.collection('users').get(t.user.id)), 9);
  const main = createSoftAuthenticator();
  await enroll(t, main, 'Hauptschlüssel');
  await enroll(t, createSoftAuthenticator(), 'Backup-Schlüssel');
  assert.equal(recoverUser(t.repo, t.user.id, { by: 'test', enrollmentId: 'enr_x', withCode: true }), 2);
  assert.equal(activeCredentials(t.repo, t.user.id).length, 0);
  assert.equal(recoveryCodesLeft(t.repo.collection('users').get(t.user.id)), 0);
  await assert.rejects(t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login' }), /no active hardware key/);
  assert.equal(t.repo.events({ type: 'security.recovery.used' }).length, 1);
});

test('the soft authenticator is a test tool only: keys are generated in memory', () => {
  // Guards against accidentally importing test helpers into the product.
  const files = ['server.mjs', 'webauthn.mjs', 'identity.mjs', 'sessions.mjs'].map((f) => readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), f), 'utf8'));
  for (const f of files) assert.ok(!/soft-authenticator|control-client/.test(f));
  assert.ok(generateKeyPairSync);
});

test('a flood of anonymous sign-in starts locks nobody out: step-ups and new sign-ins still work', async () => {
  const t = setup();
  const key = createSoftAuthenticator();
  await enroll(t, key, 'Hauptschlüssel');
  for (let i = 0; i < 1100; i += 1) await t.wa.authenticationOptions({ userId: null, purpose: 'login', decoyIds: ['AAAA'], client: `10.0.${i >> 8}.${i & 255}` });
  // One client keeps at most 5 open ceremonies; its older ones are gone.
  const first = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'login', client: 'x' });
  for (let i = 0; i < 5; i += 1) await t.wa.authenticationOptions({ userId: null, purpose: 'login', decoyIds: ['AAAA'], client: 'x' });
  await assert.rejects(t.wa.verifyAuthentication({ ceremonyId: first.ceremonyId, purpose: 'login', response: key.get(first.options, { origin: ORIGIN }) }), /unknown, used or expired/);
  // A step-up (session-bound) and a fresh sign-in from another client still succeed.
  const up = await t.wa.authenticationOptions({ userId: t.user.id, purpose: 'stepup', sessionId: 'sess1', data: { action: 'key.register' } });
  assert.ok(await t.wa.verifyAuthentication({ ceremonyId: up.ceremonyId, purpose: 'stepup', sessionId: 'sess1', response: key.get(up.options, { origin: ORIGIN }) }));
  const r = await signIn(t, key);
  assert.ok(!(r instanceof Error), String(r));
});

test('hardware attestation: by default only a Yubico-certified chain is accepted; software keys are refused', async () => {
  // Default policy with the real pinned Yubico anchors: a key certified by any other CA, a key
  // attesting itself and a key without attestation are all refused.
  const w = world();
  const strict = { w, wa: createWebAuthn({ repo: w.repo, rpId: RP, origins: [ORIGIN], now: w.clock.now }), repo: w.repo, user: createUser(w.repo, { name: 'Bo', role: 'owner' }, { by: 'test' }) };
  for (const [opts, re] of /** @type {const} */ ([[{}, /not from Yubico/], [{ attestation: 'self' }, /attested itself only/], [{ fmt: 'none' }, /no hardware attestation/]])) {
    await assert.rejects(enroll(strict, createSoftAuthenticator(opts), 'Software'), re);
  }
  assert.equal(activeCredentials(strict.repo, strict.user.id).length, 0);
  // With the test CA as the only anchor (tests only), the same checks hold: a chain from another
  // CA, a self attestation and a certificate for a different model are refused.
  const t = setup();
  await assert.rejects(enroll(t, createSoftAuthenticator({ ca: 'other' }), 'fremde CA'), /attestation|certificate|Yubico/i);
  await assert.rejects(enroll(t, createSoftAuthenticator({ attestation: 'self' }), 'selbst'), /attested itself only/);
  await assert.rejects(enroll(t, createSoftAuthenticator({ certAaguid: '00000000000000000000000000000001' }), 'falsches Modell'), /AAGUID|aaguid/);
  await assert.rejects(enroll(t, createSoftAuthenticator({ aaguid: '00000000-0000-0000-0000-000000000000', certAaguid: '00000000000000000000000000000000' }), 'ohne Modell'), /AAGUID|model/);
  // A certificate without the AAGUID extension only lets the key claim its model: refused.
  await assert.rejects(enroll(t, createSoftAuthenticator({ certAaguid: '' }), 'Modell nicht zertifiziert'), /does not certify its model/);
  const k = await enroll(t, createSoftAuthenticator(), 'echt');
  assert.equal(k.capabilities.attestation, 'yubico-verified');
  assert.match(k.capabilities.attestationCertSha256, /^[0-9A-F:]{95}$/);
});

test('hardware attestation: the AAGUID allowlist and certificate validity are enforced', async () => {
  const yk5 = 'cb69481e-8ff7-4039-93ec-0a2729a154a8';
  const only = setup({ allowedAaguids: ['ee882879-721c-4913-9775-3dfcce97072a'] });
  await assert.rejects(enroll(only, createSoftAuthenticator(), 'nicht erlaubt'), /not on the allowlist/);
  const ok = setup({ allowedAaguids: [yk5.toUpperCase()] });
  assert.equal((await enroll(ok, createSoftAuthenticator(), 'erlaubt')).capabilities.aaguid, yk5);
  // The test certificates are valid 2020–2049: outside that window the chain does not count.
  const late = setup();
  late.w.clock.advance(Date.parse('2050-06-01T00:00:00Z') - late.w.clock.now());
  await assert.rejects(enroll(late, createSoftAuthenticator(), 'abgelaufen'), /not from Yubico|expired|valid/i);
});

test('the pinned Yubico anchors check out and a tampered list fails closed', async () => {
  const { loadAnchors } = await import('./attestation.mjs');
  const { YUBICO_ANCHORS } = await import('./yubico-anchors.mjs');
  const a = loadAnchors();
  assert.equal(a.length, YUBICO_ANCHORS.length);
  assert.ok(a.some((x) => /U2F Root CA Serial 457200631/.test(x.name)));
  assert.throws(() => loadAnchors(YUBICO_ANCHORS.map((x, i) => (i === 0 ? { ...x, sha256: x.sha256.replace(/^../, '00') } : x))), /fingerprint mismatch/);
  // An intermediate without its root does not chain to anything pinned.
  assert.throws(() => loadAnchors(YUBICO_ANCHORS.filter((x) => x.role !== 'root')), /does not chain/);
  assert.throws(() => createWebAuthn({ repo: world().repo, rpId: RP, origins: [ORIGIN], attestationPolicy: 'off' }), /attestationPolicy/);
  // Only FIDO CAs end a path: the generic Yubico root and intermediates also certify PIV/OpenPGP
  // attestation CAs, so a chain that ends there is not enough.
  assert.deepEqual(a.filter((x) => x.fido).map((x) => x.name).sort(), ['Yubico FIDO Attestation A 1', 'Yubico FIDO Attestation B 1', 'Yubico FIDO Attestation B2 1', 'Yubico FIDO Root CA Serial 450203556', 'Yubico U2F Root CA Serial 457200631']);
  const { anchorOf, attestationOf } = await import('./attestation.mjs');
  const { X509Certificate } = await import('node:crypto');
  const key = createSoftAuthenticator();
  const t = setup();
  const { options } = await t.wa.registrationOptions({ user: t.user, purpose: 'register' });
  const x5c = attestationOf(key.create(options, { origin: ORIGIN })).x5c;
  const cert = new X509Certificate(TEST_CA_PEM());
  const now = t.w.clock.now();
  assert.equal(anchorOf(x5c, [{ name: 'generic', cert, fido: false }], now), null);
  assert.equal(anchorOf(x5c, [{ name: 'fido', cert, fido: true }], now), 'fido');
});
