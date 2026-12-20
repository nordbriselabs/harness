// @ts-check
/**
 * Authentication of the Central Manager's Control Center.
 *
 * One local founder account: a passphrase, stored only as an scrypt hash (random salt) in
 * `auth.json` of the central directory (0600). Sessions live in memory only (a restart logs
 * everyone out), carry a random 32-byte token sent as a Bearer header (never a cookie, so no
 * CSRF), and expire after an idle time and an absolute time. Failed logins are throttled with an
 * exponential lock-out. Nothing here ever leaves the machine.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const AUTH_FILE = 'auth.json';
export const MIN_PASSPHRASE = 12;
const PARAMS = Object.freeze({ N: 1 << 15, r: 8, p: 1, keylen: 32 });

/** @param {string} pass @param {Buffer} salt @param {{ N: number, r: number, p: number, keylen: number }} prm @returns {Promise<Buffer>} */
function scrypt(pass, salt, prm) {
  return new Promise((resolve, reject) => scryptCb(pass.normalize('NFC'), salt, prm.keylen, { N: prm.N, r: prm.r, p: prm.p, maxmem: 128 * prm.N * prm.r * 2 }, (e, k) => (e ? reject(e) : resolve(k))));
}

/** @param {string} dir */
export function hasPassphrase(dir) {
  return existsSync(path.join(dir, AUTH_FILE));
}

/**
 * Sets (or replaces) the passphrase. Replacing it ends no running server's sessions by itself;
 * the server re-reads the file on every login.
 * @param {string} dir @param {string} pass
 */
export async function setPassphrase(dir, pass) {
  if (typeof pass !== 'string' || [...pass].length < MIN_PASSPHRASE) throw new Error(`the passphrase needs at least ${MIN_PASSPHRASE} characters`);
  if (/^(.)\1*$/u.test(pass)) throw new Error('the passphrase must not repeat a single character');
  const salt = randomBytes(16);
  const hash = await scrypt(pass, salt, PARAMS);
  const file = path.join(dir, AUTH_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, kdf: 'scrypt', params: PARAMS, salt: salt.toString('base64'), hash: hash.toString('base64'), setAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** @param {string} dir @param {string} pass @returns {Promise<boolean>} */
export async function checkPassphrase(dir, pass) {
  if (typeof pass !== 'string' || !pass || pass.length > 1024) return false;
  const file = path.join(dir, AUTH_FILE);
  if (!existsSync(file)) return false;
  const a = JSON.parse(readFileSync(file, 'utf8'));
  const prm = { ...PARAMS, ...a.params };
  if (a.kdf !== 'scrypt' || prm.N > 1 << 20 || prm.keylen !== 32) throw new Error('auth.json has unexpected parameters');
  const got = await scrypt(pass, Buffer.from(a.salt, 'base64'), prm);
  const want = Buffer.from(a.hash, 'base64');
  return got.length === want.length && timingSafeEqual(got, want);
}

/** A token is stored only as its sha256, so a memory dump of the map does not yield sessions. @param {string} t */
const digest = (t) => createHash('sha256').update(t).digest('hex');

/**
 * In-memory sessions and the login throttle.
 * @param {{ dir: string, idleMinutes: number, maxHours: number, now?: () => number }} o
 */
export function createAuth(o) {
  const now = o.now ?? Date.now;
  /** @type {Map<string, { id: string, createdAt: number, lastSeen: number, hits: Record<string, number[]> }>} */
  const sessions = new Map();
  let failures = 0;
  let lockedUntil = 0;
  // One passphrase check at a time: parallel attempts would all pass the throttle before the
  // first failure is counted.
  let checking = false;

  function sweep() {
    const t = now();
    for (const [k, s] of sessions) if (t - s.lastSeen > o.idleMinutes * 60e3 || t - s.createdAt > o.maxHours * 3600e3) sessions.delete(k);
  }

  return {
    /** @param {string} pass @returns {Promise<{ ok: true, token: string, expiresAt: string } | { ok: false, error: string, retryAfterMs?: number }>} */
    async login(pass) {
      const t = now();
      if (t < lockedUntil) return { ok: false, error: 'too many failed logins; wait', retryAfterMs: lockedUntil - t };
      if (!hasPassphrase(o.dir)) return { ok: false, error: 'no passphrase set: run "node bin/manager.mjs passwd" first' };
      if (checking) return { ok: false, error: 'another login is being checked; try again', retryAfterMs: 1000 };
      checking = true;
      let good;
      try { good = await checkPassphrase(o.dir, pass); } finally { checking = false; }
      if (!good) {
        failures += 1;
        // 3 free attempts, then 30 s doubling up to 15 min.
        if (failures >= 3) lockedUntil = now() + Math.min(15 * 60e3, 30e3 * 2 ** (failures - 3));
        return { ok: false, error: 'wrong passphrase' };
      }
      failures = 0;
      lockedUntil = 0;
      sweep();
      if (sessions.size >= 20) sessions.delete(/** @type {string} */ ([...sessions.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0][0]));
      const token = randomBytes(32).toString('base64url');
      const s = { id: randomBytes(6).toString('hex'), createdAt: now(), lastSeen: now(), hits: {} };
      sessions.set(digest(token), s);
      return { ok: true, token, expiresAt: new Date(s.createdAt + o.maxHours * 3600e3).toISOString() };
    },
    /** @param {string | undefined} header the Authorization header @returns {{ id: string, hits: Record<string, number[]> } | null} */
    session(header) {
      const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(String(header ?? ''));
      if (!m) return null;
      sweep();
      const s = sessions.get(digest(m[1]));
      if (!s) return null;
      s.lastSeen = now();
      return s;
    },
    /** @param {string | undefined} header */
    logout(header) {
      const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(String(header ?? ''));
      return m ? sessions.delete(digest(m[1])) : false;
    },
    /** Ends every session (e.g. after a passphrase change). */
    logoutAll() { const n = sessions.size; sessions.clear(); return n; },
    /** Sliding-window rate limit per session and bucket. @param {{ hits: Record<string, number[]> }} s @param {string} bucket @param {number} perMinute */
    allow(s, bucket, perMinute) {
      const t = now();
      const hits = (s.hits[bucket] ??= []);
      while (hits.length && t - hits[0] > 60e3) hits.shift();
      if (hits.length >= perMinute) return false;
      hits.push(t);
      return true;
    },
    get size() { sweep(); return sessions.size; },
  };
}
