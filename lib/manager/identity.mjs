// @ts-check
/**
 * Users, roles, hardware keys, one-time tokens and recovery codes of the Control Center.
 *
 * - Every person signs in with a FIDO2 hardware key (WebAuthn, see webauthn.mjs). There is no
 *   password login and no password reset.
 * - Roles are checked on the server for every request (server.mjs): owner (administrator),
 *   project_manager, operator, read_only. Critical actions additionally need a fresh WebAuthn
 *   confirmation (step-up) and the owner role.
 * - One-time tokens (first setup, invitations, recovery) are random 256-bit values shown once and
 *   stored only as SHA-256; they expire and are consumed on use.
 * - Recovery codes (10, ~100 bit each) are shown once and stored only as SHA-256. Recovery needs a
 *   recovery code AND a recovery token that only someone with shell access to the server can
 *   create (`manager.mjs admin recovery-token`). It revokes every key and session of the person,
 *   who must then register new hardware keys.
 *
 * Binary values (credential ids, public keys) are stored as hex: the repository redacts strings
 * that look like secrets, and hex never does.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { newId } from './repository.mjs';

/** @typedef {import('./repository.mjs').Repository} Repository */

export const ROLES = /** @type {const} */ (['owner', 'project_manager', 'operator', 'read_only']);
export const ROLE_LABELS = Object.freeze({ owner: 'Owner / Administrator', project_manager: 'Projektmanager', operator: 'Operator', read_only: 'Nur lesen' });

/** What each role may do. The server checks these; the UI only hides what is not allowed. */
export const PERMISSIONS = Object.freeze({
  view: ['owner', 'project_manager', 'operator', 'read_only'],
  'self.keys': ['owner', 'project_manager', 'operator', 'read_only'],
  chat: ['owner', 'project_manager', 'operator'],
  'task.control': ['owner', 'project_manager', 'operator'],
  'memory.write': ['owner', 'project_manager', 'operator'],
  'approval.decide': ['owner', 'project_manager'],
  'project.manage': ['owner', 'project_manager'],
  'provider.check': ['owner', 'project_manager'],
  'cloud.run': ['owner', 'project_manager'],
  admin: ['owner'],
});

/**
 * Actions that need the owner role AND a fresh WebAuthn confirmation bound to the action.
 * Freigaben für kritische Aktionen, neue Schlüssel, Provider, Secrets, Runner, Kosten, Löschen.
 */
export const CRITICAL_ACTIONS = Object.freeze({
  'key.register': 'Neuen Hardware-Schlüssel registrieren',
  'key.revoke': 'Hardware-Schlüssel widerrufen',
  'user.create': 'Neuen Benutzer oder Administrator anlegen',
  'user.change': 'Rolle oder Status eines Benutzers ändern',
  'secret.set': 'Provider-Zugang oder API-Schlüssel setzen oder ändern',
  'security.change': 'Sicherheitskonfiguration ändern',
  'runner.register': 'Runner registrieren',
  'runner.revoke': 'Runner widerrufen',
  'cost.change': 'Kostenlimits ändern',
  'project.remove': 'Projekt entfernen',
  'approval.critical': 'Kritische Freigabe erteilen (destruktiv, kostenpflichtig, Merge)',
  'session.revoke': 'Sitzungen widerrufen',
  'recovery.codes': 'Neue Recovery-Codes erzeugen',
});

/** @param {any} user @param {string} perm @param {string | null} [projectId] */
export function can(user, perm, projectId = null) {
  if (!user || user.status !== 'active') return false;
  const roles = /** @type {Record<string, readonly string[]>} */ (PERMISSIONS)[perm];
  if (!roles || !roles.includes(user.role)) return false;
  const scope = projectScope(user);
  if (scope) {
    // A person limited to projects acts and sees only there. What spans all projects (chat,
    // stop-all, new projects, global memory, unfiltered logs) needs an unlimited person.
    if (projectId === null) return perm === 'view' || perm === 'self.keys';
    if (projectId !== '*' && !scope.includes(projectId)) return false;
  }
  return true;
}

/**
 * The projects a person is limited to, or null for all. Owners are never limited.
 * @param {any} user @returns {string[] | null}
 */
export function projectScope(user) {
  return user && user.role !== 'owner' && Array.isArray(user.projects) ? user.projects : null;
}

const sha = (/** @type {string} */ s) => createHash('sha256').update(s).digest('hex');
/** @param {string} a @param {string} b */
const sameHex = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

// --- users -------------------------------------------------------------------------------------

/** @param {Repository} repo */
export const users = (repo) => repo.collection('users');

/** @param {Repository} repo @returns {any[]} */
export function activeOwners(repo) {
  return users(repo).list((u) => u.role === 'owner' && u.status === 'active');
}

/**
 * @param {Repository} repo @param {{ name: string, role: string, projects?: string[] | null }} o @param {{ by: string }} who
 */
export function createUser(repo, o, who) {
  const name = String(o.name ?? '').trim();
  if (!name || name.length > 80 || /[\u0000-\u001f]/.test(name)) throw new Error('a name of 1–80 characters is needed');
  if (!ROLES.includes(/** @type {any} */ (o.role))) throw new Error(`role must be one of ${ROLES.join(', ')}`);
  if (users(repo).list((u) => u.status !== 'removed' && u.name.toLowerCase() === name.toLowerCase()).length) throw new Error(`a user named ${name} exists`);
  const projects = o.projects === undefined || o.projects === null ? null : o.projects.map(String);
  const u = users(repo).create({ id: newId('usr'), name, role: o.role, projects, status: 'active', createdBy: who.by, handle: randomBytes(32).toString('hex') });
  repo.record('security.user.created', { userId: u.id, role: u.role, by: who.by });
  return u;
}

/**
 * Changes role, projects or status. The last active owner can never be demoted or disabled.
 * @param {Repository} repo @param {string} id @param {{ role?: string, projects?: string[] | null, status?: 'active' | 'disabled' }} patch @param {{ by: string }} who
 */
export function changeUser(repo, id, patch, who) {
  const u = users(repo).get(id);
  if (!u) throw new Error('user not found');
  if (patch.role !== undefined && !ROLES.includes(/** @type {any} */ (patch.role))) throw new Error(`role must be one of ${ROLES.join(', ')}`);
  if (patch.status !== undefined && !['active', 'disabled'].includes(patch.status)) throw new Error('status must be active or disabled');
  const losesOwner = u.role === 'owner' && u.status === 'active' && ((patch.role && patch.role !== 'owner') || patch.status === 'disabled');
  if (losesOwner && activeOwners(repo).length <= 1) throw new Error('the last active owner cannot be demoted or disabled');
  const out = users(repo).update(id, (x) => ({ ...x, ...(patch.role ? { role: patch.role } : {}), ...(patch.projects !== undefined ? { projects: patch.projects } : {}), ...(patch.status ? { status: patch.status } : {}) }));
  repo.record('security.user.changed', { userId: id, patch, by: who.by });
  return out;
}

// --- hardware keys (WebAuthn credentials) ------------------------------------------------------

/** @param {Repository} repo */
export const credentials = (repo) => repo.collection('credentials');

/** @param {Repository} repo @param {string} userId @returns {any[]} */
export function activeCredentials(repo, userId) {
  return credentials(repo).list((c) => c.userId === userId && !c.revokedAt);
}

/** @param {Repository} repo @param {string} credentialIdHex */
export function findCredential(repo, credentialIdHex) {
  return credentials(repo).list((c) => c.credentialIdHex === credentialIdHex)[0] ?? null;
}

/**
 * Stores a verified registration.
 * @param {Repository} repo @param {string} userId
 * @param {{ name: string, credentialIdHex: string, publicKeyHex: string, counter: number, transports: string[], capabilities: Record<string, any> }} c
 * @param {{ by: string }} who
 */
export function addCredential(repo, userId, c, who) {
  if (findCredential(repo, c.credentialIdHex)) throw new Error('this key is already registered');
  const name = String(c.name || 'Sicherheitsschlüssel').trim().slice(0, 60);
  const rec = credentials(repo).create({ id: newId('key'), userId, name, credentialIdHex: c.credentialIdHex, publicKeyHex: c.publicKeyHex, counter: c.counter, transports: c.transports ?? [], capabilities: c.capabilities, lastUsedAt: null, lastTestedAt: null, revokedAt: null, revokedBy: null });
  repo.record('security.key.registered', { userId, keyId: rec.id, name, aaguid: c.capabilities?.aaguid, fmt: c.capabilities?.fmt, by: who.by });
  return rec;
}

/** @param {Repository} repo @param {string} id @param {{ counter: number, test?: boolean }} o */
export function markCredentialUsed(repo, id, o) {
  const t = repo.iso();
  return credentials(repo).update(id, (c) => ({ ...c, counter: o.counter, lastUsedAt: t, ...(o.test ? { lastTestedAt: t } : {}) }));
}

/** @param {Repository} repo @param {string} id @param {string} name */
export function renameCredential(repo, id, name) {
  const n = String(name ?? '').trim();
  if (!n || n.length > 60) throw new Error('a name of 1–60 characters is needed');
  return credentials(repo).update(id, (c) => ({ ...c, name: n }));
}

/**
 * Revokes one key. A person's last active key can only go through recovery, never by itself
 * (that would lock the owner out); a lost key is revoked while the other one still works.
 * @param {Repository} repo @param {string} id @param {{ by: string, reason?: string, force?: boolean }} who
 */
export function revokeCredential(repo, id, who) {
  const c = credentials(repo).get(id);
  if (!c) throw new Error('key not found');
  if (c.revokedAt) return c;
  if (!who.force && activeCredentials(repo, c.userId).length <= 1) throw new Error('the last active key cannot be revoked; register a replacement key first (or use recovery)');
  const out = credentials(repo).update(id, (x) => ({ ...x, revokedAt: repo.iso(), revokedBy: who.by }));
  repo.record('security.key.revoked', { userId: c.userId, keyId: id, name: c.name, by: who.by, reason: who.reason ?? null });
  return out;
}

// --- one-time tokens ---------------------------------------------------------------------------

export const ENROLLMENT_PURPOSES = /** @type {const} */ (['register', 'recovery']);

/**
 * Creates a one-time token for a person: `register` (first key of a new person or the owner's
 * first setup) or `recovery`. Returns the token once; only its hash is stored.
 * A recovery token normally also needs one of the person's recovery codes (`requireCode`);
 * a break-glass token without code exists for the case that codes and keys are both gone.
 * @param {Repository} repo @param {{ userId: string, purpose: 'register' | 'recovery', ttlMinutes: number, requireCode?: boolean }} o @param {{ by: string }} who
 */
export function createEnrollment(repo, o, who) {
  if (!ENROLLMENT_PURPOSES.includes(o.purpose)) throw new Error('unknown purpose');
  if (!users(repo).get(o.userId)) throw new Error('user not found');
  // One open token per person and purpose: a new one replaces the old.
  for (const e of repo.collection('enrollments').list((x) => x.userId === o.userId && x.purpose === o.purpose && !x.usedAt)) repo.collection('enrollments').update(e.id, (x) => ({ ...x, usedAt: repo.iso(), replaced: true }));
  const token = randomBytes(32).toString('base64url');
  const rec = repo.collection('enrollments').create({ id: newId('enr'), userId: o.userId, purpose: o.purpose, hash: sha(token), requireCode: o.purpose === 'recovery' ? o.requireCode !== false : false, expiresAt: new Date(repo.now() + o.ttlMinutes * 60e3).toISOString(), usedAt: null, createdBy: who.by });
  repo.record(`security.enrollment.${o.purpose}`, { userId: o.userId, enrollmentId: rec.id, expiresAt: rec.expiresAt, requireCode: rec.requireCode, by: who.by });
  return { token, enrollment: rec };
}

/**
 * Finds a valid token without consuming it.
 * @param {Repository} repo @param {string} token @param {'register' | 'recovery'} purpose
 */
export function peekEnrollment(repo, token, purpose) {
  if (typeof token !== 'string' || token.length < 30 || token.length > 100) return null;
  const h = sha(token);
  const now = repo.now();
  return repo.collection('enrollments').list((e) => e.purpose === purpose && !e.usedAt && Date.parse(e.expiresAt) > now && sameHex(e.hash, h))[0] ?? null;
}

/** Consumes a token; false if it was used meanwhile. @param {Repository} repo @param {string} id */
export function consumeEnrollment(repo, id) {
  let ok = false;
  repo.collection('enrollments').update(id, (e) => { if (e.usedAt) return null; ok = true; return { ...e, usedAt: repo.iso() }; });
  return ok;
}

/**
 * Recovery: revokes every key of the person and their recovery codes. The caller ends their
 * sessions. The person then registers new keys in a limited enrollment session.
 * @param {Repository} repo @param {string} userId @param {{ by: string, enrollmentId: string, withCode: boolean }} o
 */
export function recoverUser(repo, userId, o) {
  const keys = activeCredentials(repo, userId);
  for (const k of keys) revokeCredential(repo, k.id, { by: o.by, reason: 'recovery', force: true });
  users(repo).update(userId, (u) => ({ ...u, recoveryCodes: [], recoveredAt: repo.iso() }));
  repo.record('security.recovery.used', { userId, enrollmentId: o.enrollmentId, withCode: o.withCode, keysRevoked: keys.length, by: o.by });
  return keys.length;
}

// --- recovery codes ----------------------------------------------------------------------------

const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i

/** 20 characters from a 31-letter alphabet ≈ 99 bit. */
function newCode() {
  const b = randomBytes(20);
  let s = '';
  for (let i = 0; i < 20; i += 1) s += CODE_ALPHABET[b[i] % CODE_ALPHABET.length];
  return `${s.slice(0, 5)}-${s.slice(5, 10)}-${s.slice(10, 15)}-${s.slice(15)}`;
}
const normCode = (/** @type {string} */ c) => String(c ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Replaces the person's recovery codes. Returns the 10 new codes once.
 * @param {Repository} repo @param {string} userId @param {{ by: string }} who
 */
export function newRecoveryCodes(repo, userId, who) {
  const codes = Array.from({ length: 10 }, newCode);
  users(repo).update(userId, (u) => ({ ...u, recoveryCodes: codes.map((c) => ({ hash: sha(normCode(c)), usedAt: null })), recoveryCodesAt: repo.iso() }));
  repo.record('security.recovery.codes_created', { userId, by: who.by });
  return codes;
}

/** Uses one recovery code (single use). @param {Repository} repo @param {string} userId @param {string} code */
export function useRecoveryCode(repo, userId, code) {
  const h = sha(normCode(code));
  let ok = false;
  users(repo).update(userId, (u) => {
    const list = (u.recoveryCodes ?? []).map((/** @type {any} */ c) => {
      if (!ok && !c.usedAt && sameHex(c.hash, h)) { ok = true; return { ...c, usedAt: repo.iso() }; }
      return c;
    });
    return ok ? { ...u, recoveryCodes: list } : null;
  });
  return ok;
}

/** @param {any} u */
export function recoveryCodesLeft(u) {
  return (u?.recoveryCodes ?? []).filter((/** @type {any} */ c) => !c.usedAt).length;
}

/** The person as the UI may see it (no hashes, no handle). @param {any} u */
export function publicUser(u) {
  if (!u) return null;
  return { id: u.id, name: u.name, role: u.role, roleLabel: /** @type {any} */ (ROLE_LABELS)[u.role], projects: u.projects, status: u.status, createdAt: u.createdAt, recoveryCodesLeft: recoveryCodesLeft(u) };
}

/** A key as the UI may see it (no public key). @param {any} c */
export function publicCredential(c) {
  return { id: c.id, userId: c.userId, name: c.name, createdAt: c.createdAt, lastUsedAt: c.lastUsedAt, lastTestedAt: c.lastTestedAt, revokedAt: c.revokedAt, capabilities: c.capabilities, transports: c.transports };
}
