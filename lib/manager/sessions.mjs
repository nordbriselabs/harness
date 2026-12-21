// @ts-check
/**
 * Server-side sessions of the Control Center.
 *
 * - The browser holds only a random 256-bit token in a cookie: HttpOnly, SameSite=Strict, Path=/,
 *   and over HTTPS `Secure` with the `__Host-` prefix (no Domain, cannot be set by a subdomain).
 *   The server keeps only the token's SHA-256 and everything else (person, key used, expiry).
 * - Sessions live in memory: a restart of the manager ends every session (deliberately; nothing
 *   that signs someone in is ever written to disk).
 * - CSRF: every state-changing request carries the session's CSRF token in `X-CSRF-Token`
 *   (compared in constant time). Origin, Host and Sec-Fetch-Site are checked by the server too.
 * - Rotation: a sign-in always creates a new session; a step-up rotates the token.
 * - Expiry: idle and absolute, both configurable (settings.manager.sessionIdleMinutes / MaxHours).
 * - Step-up: a fresh WebAuthn confirmation unlocks one named critical action for 2 minutes, once.
 * - Kinds: `full` (normal sign-in) and `enroll` (only registering a first key after setup,
 *   invitation or recovery; nothing else is reachable with it).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const STEP_UP_MS = 120_000;
const ENROLL_MS = 15 * 60e3;
const sha = (/** @type {string} */ s) => createHash('sha256').update(s).digest('hex');

/**
 * @typedef {{ id: string, tokenHash: string, csrf: string, userId: string, keyId: string | null, kind: 'full' | 'enroll',
 *             createdAt: number, lastSeen: number, ip: string, agent: string, stepUps: Map<string, number>, hits: Record<string, number[]>,
 *             enrollPurpose?: string }} Session
 */

/**
 * @param {{ idleMinutes: number, maxHours: number, secure: boolean, now?: () => number, maxPerUser?: number }} o
 */
export function createSessions(o) {
  const now = o.now ?? Date.now;
  const cookieName = o.secure ? '__Host-nb_session' : 'nb_session';
  /** @type {Map<string, Session>} by token hash */
  const byHash = new Map();
  /** Failed sign-in attempts per client address. @type {Map<string, { n: number, until: number }>} */
  const failures = new Map();
  /** @type {Map<string, number[]>} */
  const clientHits = new Map();

  /** @param {Session} s */
  function expired(s) {
    const t = now();
    if (s.kind === 'enroll') return t - s.createdAt > ENROLL_MS;
    return t - s.lastSeen > o.idleMinutes * 60e3 || t - s.createdAt > o.maxHours * 3600e3;
  }
  function sweep() { for (const [k, s] of byHash) if (expired(s)) byHash.delete(k); }

  /** @param {string | undefined} header */
  function tokenFrom(header) {
    for (const part of String(header ?? '').split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      if (part.slice(0, i).trim() === cookieName) {
        const v = part.slice(i + 1).trim();
        return /^[A-Za-z0-9_-]{43}$/.test(v) ? v : null;
      }
    }
    return null;
  }

  /** @param {string} token @param {number} maxAgeS */
  function cookie(token, maxAgeS) {
    return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${o.secure ? '; Secure' : ''}`;
  }

  const api = {
    cookieName,
    /**
     * A new session after a verified sign-in (always new: rotation on authentication).
     * @param {{ userId: string, keyId: string | null, kind?: 'full' | 'enroll', ip?: string, agent?: string, enrollPurpose?: string }} a
     * @returns {{ session: Session, setCookie: string }}
     */
    create(a) {
      sweep();
      const token = randomBytes(32).toString('base64url');
      /** @type {Session} */
      const s = {
        id: randomBytes(8).toString('hex'), tokenHash: sha(token), csrf: randomBytes(32).toString('base64url'),
        userId: a.userId, keyId: a.keyId, kind: a.kind ?? 'full', createdAt: now(), lastSeen: now(),
        ip: String(a.ip ?? '').slice(0, 64), agent: String(a.agent ?? '').slice(0, 160), stepUps: new Map(), hits: {},
        ...(a.enrollPurpose ? { enrollPurpose: a.enrollPurpose } : {}),
      };
      // At most maxPerUser sessions per person: the oldest goes.
      const mine = [...byHash.entries()].filter(([, x]) => x.userId === a.userId).sort((x, y) => x[1].lastSeen - y[1].lastSeen);
      while (mine.length >= (o.maxPerUser ?? 10)) byHash.delete(/** @type {any} */ (mine.shift())[0]);
      byHash.set(s.tokenHash, s);
      const maxAge = s.kind === 'enroll' ? ENROLL_MS / 1000 : o.maxHours * 3600;
      return { session: s, setCookie: cookie(token, maxAge) };
    },
    /** The session of a request, or null. Touches lastSeen. @param {string | undefined} cookieHeader */
    get(cookieHeader) {
      const token = tokenFrom(cookieHeader);
      if (!token) return null;
      const h = sha(token);
      const s = byHash.get(h);
      if (!s) return null;
      if (expired(s)) { byHash.delete(h); return null; }
      s.lastSeen = now();
      return s;
    },
    /** Issues a new token for the same session (after a step-up). @param {Session} s */
    rotate(s) {
      byHash.delete(s.tokenHash);
      const token = randomBytes(32).toString('base64url');
      s.tokenHash = sha(token);
      byHash.set(s.tokenHash, s);
      return cookie(token, Math.max(1, Math.floor((s.createdAt + o.maxHours * 3600e3 - now()) / 1000)));
    },
    /** Constant-time CSRF check. @param {Session} s @param {unknown} header */
    csrfOk(s, header) {
      if (typeof header !== 'string' || header.length !== s.csrf.length) return false;
      return timingSafeEqual(Buffer.from(header), Buffer.from(s.csrf));
    },
    /** @param {Session} s @param {string} action */
    grantStepUp(s, action) { s.stepUps.set(action, now() + STEP_UP_MS); },
    /** Uses a step-up for `action` (single use). @param {Session} s @param {string} action */
    consumeStepUp(s, action) {
      const until = s.stepUps.get(action);
      s.stepUps.delete(action);
      return until !== undefined && until >= now();
    },
    /** @param {Session} s @param {string} action */
    hasStepUp(s, action) { const u = s.stepUps.get(action); return u !== undefined && u >= now(); },
    /** Ends one session by its public id. @param {string} id */
    revoke(id) {
      for (const [k, s] of byHash) if (s.id === id) { byHash.delete(k); return s; }
      return null;
    },
    /** Ends every session of a person (except one). @param {string} userId @param {string | null} [exceptId] */
    revokeUser(userId, exceptId = null) {
      let n = 0;
      for (const [k, s] of byHash) if (s.userId === userId && s.id !== exceptId) { byHash.delete(k); n += 1; }
      return n;
    },
    /** Ends every session that was opened with a key (after the key is revoked). @param {string} keyId */
    revokeKey(keyId) {
      let n = 0;
      for (const [k, s] of byHash) if (s.keyId === keyId) { byHash.delete(k); n += 1; }
      return n;
    },
    /** @param {string | null} [userId] */
    list(userId = null) {
      sweep();
      return [...byHash.values()].filter((s) => !userId || s.userId === userId).map((s) => ({
        id: s.id, userId: s.userId, keyId: s.keyId, kind: s.kind, ip: s.ip, agent: s.agent,
        createdAt: new Date(s.createdAt).toISOString(), lastSeen: new Date(s.lastSeen).toISOString(),
        expiresAt: new Date(s.kind === 'enroll' ? s.createdAt + ENROLL_MS : Math.min(s.createdAt + o.maxHours * 3600e3, s.lastSeen + o.idleMinutes * 60e3)).toISOString(),
      }));
    },
    /** A cookie that deletes the session cookie. */
    clearCookie() { return `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${o.secure ? '; Secure' : ''}`; },
    /** Sliding-window limit per session and bucket. @param {Session} s @param {string} bucket @param {number} perMinute */
    allow(s, bucket, perMinute) {
      const t = now();
      const hits = (s.hits[bucket] ??= []);
      while (hits.length && t - hits[0] > 60e3) hits.shift();
      if (hits.length >= perMinute) return false;
      hits.push(t);
      return true;
    },
    /**
     * Rate limit for requests without a session (per client address and bucket). The map is
     * bounded: past 5000 clients the least recently seen ones go, not everyone's history.
     * @param {string} who @param {string} bucket @param {number} perMinute
     */
    allowClient(who, bucket, perMinute) {
      const t = now();
      const k = `${bucket}\u0000${who}`;
      const hits = (clientHits.get(k) ?? []).filter((x) => t - x < 60e3);
      clientHits.delete(k);
      if (hits.length >= perMinute) { clientHits.set(k, hits); return false; }
      hits.push(t);
      clientHits.set(k, hits);
      while (clientHits.size > 5000) clientHits.delete(/** @type {string} */ (clientHits.keys().next().value));
      return true;
    },
    /** Forgets the rate-limit history of one client (tests, operator reset). @param {string} who */
    resetClient(who) { for (const k of [...clientHits.keys()]) if (k.endsWith(`\u0000${who}`)) clientHits.delete(k); },
    /**
     * Throttle for failed sign-ins per client address: 5 free failures, then 30 s doubling up to
     * 15 min. There is no global lock (an attacker could otherwise lock the owner out); guessing
     * is not a threat to WebAuthn, the throttle only limits noise and load.
     * @param {string} who
     */
    throttled(who) {
      const f = failures.get(who);
      return f && f.until > now() ? f.until - now() : 0;
    },
    /** @param {string} who @param {boolean} ok */
    noteAttempt(who, ok) {
      if (ok) { failures.delete(who); return; }
      const f = failures.get(who) ?? { n: 0, until: 0 };
      failures.delete(who);
      f.n += 1;
      if (f.n >= 5) f.until = now() + Math.min(15 * 60e3, 30e3 * 2 ** (f.n - 5));
      failures.set(who, f);
      // Bounded, oldest first: a flood of addresses cannot reset everyone's throttle.
      while (failures.size > 5000) failures.delete(/** @type {string} */ (failures.keys().next().value));
    },
    get size() { sweep(); return byHash.size; },
  };
  return api;
}

/** @typedef {ReturnType<typeof createSessions>} Sessions */
