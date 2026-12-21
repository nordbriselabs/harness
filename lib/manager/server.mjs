// @ts-check
/**
 * The Control Center of the Central AI Manager: the web UI and its JSON API.
 *
 * Security (see docs/WEBAUTHN_SECURITY.md):
 * - Sign-in only with a FIDO2 hardware key (WebAuthn, user verification required). There is no
 *   password login, no password reset and no other way in (webauthn.mjs, identity.mjs).
 * - Local mode: http://localhost:<port>, bound to 127.0.0.1. Server mode: behind a TLS reverse
 *   proxy at `publicOrigin` (https); the WebAuthn RP ID is its host name. Host, Origin and
 *   Sec-Fetch-Site are checked on every request; a POST without the exact Origin is refused.
 * - Server-side sessions in a cookie (HttpOnly, SameSite=Strict, `__Host-` + Secure over HTTPS),
 *   CSRF token header on every POST, idle and absolute expiry, rotation, revocation (sessions.mjs).
 * - Every route names the permission it needs; roles are checked here on the server for every
 *   request (identity.mjs PERMISSIONS). Critical actions additionally need a fresh WebAuthn
 *   confirmation bound to that action (step-up), and the person must have two active keys.
 * - JSON only, 64 KiB body limit, rate limits per session and per client for sign-in.
 * - Strict CSP, no inline script, the page renders data with textContent only.
 * - Responses never contain a credential (the repository scrubs every record; keys are shown
 *   without public keys; one-time tokens and recovery codes are shown exactly once).
 *
 * A background loop ticks the scheduler so work proceeds while the server runs.
 */
import { createServer } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { INDEX_HTML, APP_CSS, APP_JS } from './ui.mjs';
import { chat, overview, checkAccount, decideUnderPolicy, search } from './central.mjs';
import { correct, forget, grantCrossProject, remember, revokeGrant } from './memory.mjs';
import { editProject, registerProject, removeProject, setProjectStatus } from './registry.mjs';
import { children } from './tasks.mjs';
import { openStore } from '../store.mjs';
import { openContext, snapshot } from '../control.mjs';
import { accessConfig } from './settings.mjs';
import { createSessions } from './sessions.mjs';
import { createWebAuthn } from './webauthn.mjs';
import { createSecrets, masterKey } from './secrets.mjs';
import { createCloudService } from '../cloud/service.mjs';
import { cloudRoutes } from '../cloud/routes.mjs';
import { runnerApi, runnerAdminRoutes } from '../runner/routes.mjs';
import {
  CRITICAL_ACTIONS, ROLES, activeCredentials, addCredential, can, projectScope, changeUser, consumeEnrollment, createEnrollment, createUser, credentials,
  newRecoveryCodes, peekEnrollment, publicCredential, publicUser, recoverUser, recoveryCodesLeft, renameCredential, revokeCredential, useRecoveryCode, users,
} from './identity.mjs';

const HEADERS = Object.freeze({
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cache-control': 'no-store',
  'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(self), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)',
});
const BODY_LIMIT = 65_536;
const INVITE_MINUTES = 60;

/** The session key of a step-up: the action, bound to a target when there is one. @param {string} action @param {string} target */
const stepUpKey = (action, target) => (target ? `${action}\u0000${target}` : action);

class HttpError extends Error {
  /** @param {number} status @param {string} message @param {Record<string, any>} [extra] */
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

/**
 * An approval is critical when it may cost money, cannot be undone, merges, deletes or starts a
 * cloud agent. Approving one needs the owner and a step-up; rejecting never does.
 * @param {any} a
 */
export function isCriticalApproval(a) {
  const kind = String(a?.action?.kind ?? '');
  return a?.explanation?.cost === 'possible' || a?.explanation?.reversible === false || /merge|delete|remove|destroy|cloud|deploy|push/.test(kind)
    || (a?.action?.params?.classes ?? []).some((/** @type {string} */ c) => ['billable', 'destructive', 'network'].includes(c));
}

/**
 * @param {any} mgr an opened manager (central.mjs openManager)
 * @param {{ tickMs?: number, now?: () => number, onError?: (e: unknown) => void, routes?: (ctx: any) => Promise<any>,
 *           secrets?: import('./secrets.mjs').Secrets, cloud?: import('../cloud/service.mjs').CloudService, attestationAnchors?: string[] }} [o]
 *   routes: extra authenticated routes (tests); cloud and secrets default to the real ones.
 *   attestationAnchors: tests only (a test CA instead of the pinned Yubico anchors); no setting
 *   or environment variable reaches it.
 */
export function createManagerServer(mgr, o = {}) {
  const s = mgr.settings.manager;
  const access = accessConfig(s, mgr.env ?? {});
  const sessions = createSessions({ idleMinutes: s.sessionIdleMinutes, maxHours: s.sessionMaxHours, secure: access.publicOrigin !== null, now: o.now });
  const runners = runnerApi({ hub: mgr.runnerHub, sessions });
  const repo = mgr.repo;
  const decoySecret = randomBytes(32);
  const secrets = o.secrets ?? createSecrets({ repo, key: masterKey(mgr.dir, mgr.env ?? {}) });
  const cloud = o.cloud ?? createCloudService(mgr, { secrets, now: o.now });
  const cloudApi = cloudRoutes({ secrets, cloud });
  const runnerAdmin = runnerAdminRoutes({ hub: mgr.runnerHub });
  /** @param {any} ctx */
  const extraRoutes = async (ctx) => (o.routes ? await o.routes(ctx) : undefined) ?? (await runnerAdmin(ctx)) ?? cloudApi(ctx);
  let ticks = 0;
  let cloudTicking = false;
  /** @type {import('./webauthn.mjs').WebAuthn | null} */
  let wa = null;
  let ticking = false;
  /** @type {any} */
  let timer = null;

  /** The expected origin (local mode knows its port only after listen). */
  function origin() {
    if (access.publicOrigin) return access.publicOrigin;
    return `http://localhost:${/** @type {any} */ (server.address()).port}`;
  }
  function webauthn() {
    wa ??= createWebAuthn({ repo, rpId: access.rpId, origins: [origin()], requireDeviceBound: access.requireDeviceBound, attestationPolicy: access.attestationPolicy, allowedAaguids: access.allowedAaguids, trustAnchors: o.attestationAnchors, now: o.now });
    return wa;
  }

  /** One scheduler pass in the background; never two at once. */
  function kick() {
    // Cloud tasks: every 10th pass (30 s with the default loop), only when switched on.
    ticks += 1;
    if (mgr.settings.cloud?.enabled && !cloudTicking && ticks % 10 === 1) {
      cloudTicking = true;
      cloud.tick().catch((/** @type {unknown} */ e) => repo.record('cloud.error', { error: msg(e) })).finally(() => { cloudTicking = false; });
    }
    if (ticking) return;
    ticking = true;
    mgr.scheduler.tick().catch((/** @type {unknown} */ e) => { repo.record('scheduler.error', { error: String(e instanceof Error ? e.message : e).slice(0, 300) }); o.onError?.(e); }).finally(() => { ticking = false; });
  }

  /** @param {import('node:http').IncomingMessage} req */
  function clientOf(req) {
    if (access.trustProxy) {
      const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      if (hops.length) return hops[hops.length - 1].slice(0, 64);
    }
    return String(req.socket.remoteAddress ?? '').slice(0, 64);
  }

  /** Decoy credential ids for an unknown name: stable per name, never valid. @param {string} name */
  function decoys(name) {
    return [0, 1].map((i) => createHmac('sha256', decoySecret).update(`${i}:${name.toLowerCase()}`).digest().subarray(0, 32).toString('base64url'));
  }

  const server = createServer(async (req, res) => {
    /** @type {string[]} */
    const cookies = [];
    /** @param {number} code @param {string} type @param {string} body @param {Record<string, string>} [extra] */
    const send = (code, type, body, extra = {}) => {
      /** @type {Record<string, any>} */
      const h = { ...HEADERS, 'content-type': type, ...extra };
      if (access.publicOrigin) h['strict-transport-security'] = 'max-age=63072000; includeSubDomains';
      if (cookies.length) h['set-cookie'] = cookies;
      res.writeHead(code, h);
      res.end(body);
    };
    const json = (/** @type {number} */ code, /** @type {unknown} */ v) => send(code, 'application/json; charset=utf-8', JSON.stringify(v));
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      // Liveness for the container health check: no data, any host.
      if (req.method === 'GET' && url.pathname === '/healthz') return json(200, { ok: true });
      // Runner protocol: bearer tokens only, no cookies, any host (runners connect from the
      // server itself or from the user's computer; nothing here is reachable through a browser
      // session, so DNS rebinding and CSRF do not apply).
      if (url.pathname.startsWith('/runner/v1/')) return await runners(req, url, clientOf(req), json);

      const port = /** @type {any} */ (server.address()).port;
      const host = String(req.headers.host ?? '');
      if (access.publicOrigin) {
        if (host !== new URL(access.publicOrigin).host) return json(421, { error: 'wrong host' });
      } else {
        // WebAuthn needs a domain as RP ID: the Control Center runs on localhost, 127.0.0.1 redirects.
        if (host === `127.0.0.1:${port}` && req.method === 'GET' && !url.pathname.startsWith('/api/')) return send(302, 'text/plain; charset=utf-8', 'use localhost', { location: `http://localhost:${port}${url.pathname}` });
        if (host !== `localhost:${port}`) return json(421, { error: `wrong host: open http://localhost:${port}` });
      }
      const expected = origin();
      const reqOrigin = req.headers.origin;
      if (reqOrigin !== undefined && reqOrigin !== expected) return json(403, { error: 'wrong origin' });
      const fetchSite = req.headers['sec-fetch-site'];
      if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') return json(403, { error: 'cross-site request' });

      if (req.method === 'GET' && url.pathname === '/') return send(200, 'text/html; charset=utf-8', INDEX_HTML);
      if (req.method === 'GET' && url.pathname === '/app.js') return send(200, 'text/javascript; charset=utf-8', APP_JS);
      if (req.method === 'GET' && url.pathname === '/app.css') return send(200, 'text/css; charset=utf-8', APP_CSS);
      if (!url.pathname.startsWith('/api/')) return json(404, { error: 'not found' });

      /** @type {any} */
      let body = {};
      if (req.method === 'POST') {
        // A state change always comes from the page itself: exact Origin required.
        if (reqOrigin !== expected) return json(403, { error: 'missing origin' });
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return json(415, { error: 'JSON only' });
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > BODY_LIMIT) return json(413, { error: 'too large' }); }
        if (raw) { try { body = JSON.parse(raw); } catch { return json(400, { error: 'invalid JSON' }); } }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'a JSON object is expected' });
      } else if (req.method !== 'GET') return json(405, { error: 'method not allowed' });

      const path = url.pathname;
      const client = clientOf(req);
      const agent = String(req.headers['user-agent'] ?? '');
      let session = sessions.get(req.headers.cookie);
      /** @type {any} */
      let user = session ? users(repo).get(session.userId) : null;
      if (session && (!user || user.status !== 'active')) { sessions.revokeUser(session.userId); session = null; user = null; }

      // --- sign-in (no session needed) ---------------------------------------------------------
      if (req.method === 'GET' && path === '/api/auth/status') {
        return json(200, {
          signedIn: !!session, kind: session?.kind ?? null, csrf: session?.csrf ?? null, user: session ? publicUser(user) : null,
          keys: session ? activeCredentials(repo, user.id).length : null, rpId: access.rpId, origin: expected,
          setupPending: !users(repo).list((u) => u.role === 'owner').some((u) => activeCredentials(repo, u.id).length > 0),
          criticalActions: CRITICAL_ACTIONS,
        });
      }
      if (path === '/api/auth/login/options' && req.method === 'POST') {
        const wait = sessions.throttled(client);
        if (wait) return json(429, { error: 'too many failed sign-ins; wait', retryAfterMs: wait });
        if (!sessions.allowClient(client, 'login-options', 20)) return json(429, { error: 'too many sign-in starts; wait a minute', retryAfterMs: 60_000 });
        const name = String(body.name ?? '').trim().slice(0, 80);
        if (!name) throw new HttpError(400, 'name needed');
        const u = users(repo).list((x) => x.status === 'active' && x.name.toLowerCase() === name.toLowerCase())[0];
        const has = u && activeCredentials(repo, u.id).length > 0;
        const r = await webauthn().authenticationOptions(has ? { userId: u.id, purpose: 'login', client } : { userId: null, purpose: 'login', decoyIds: decoys(name), client });
        return json(200, r);
      }
      if (path === '/api/auth/login/verify' && req.method === 'POST') {
        const wait = sessions.throttled(client);
        if (wait) return json(429, { error: 'too many failed sign-ins; wait', retryAfterMs: wait });
        let r;
        try { r = await webauthn().verifyAuthentication({ ceremonyId: body.ceremonyId, purpose: 'login', response: body.response }); } catch (e) {
          sessions.noteAttempt(client, false);
          repo.record('security.login.failed', { client, reason: msg(e) });
          throw new HttpError(401, `sign-in failed: ${msg(e)}`);
        }
        const u = users(repo).get(r.userId);
        if (!u || u.status !== 'active') throw new HttpError(401, 'sign-in failed: this person is disabled');
        sessions.noteAttempt(client, true);
        if (session) sessions.revoke(session.id);
        const c = sessions.create({ userId: u.id, keyId: r.keyId, kind: 'full', ip: client, agent });
        cookies.push(c.setCookie);
        repo.record('security.login', { userId: u.id, keyId: r.keyId, sessionId: c.session.id, client });
        return json(200, { csrf: c.session.csrf, user: publicUser(u), keys: activeCredentials(repo, u.id).length });
      }
      // First setup, invitation or recovery: a one-time token opens a limited enrollment session.
      if (path === '/api/auth/enroll/start' && req.method === 'POST') {
        const wait = sessions.throttled(client);
        if (wait) return json(429, { error: 'too many failed attempts; wait', retryAfterMs: wait });
        const purpose = body.purpose === 'recovery' ? 'recovery' : 'register';
        const e = peekEnrollment(repo, String(body.token ?? ''), purpose);
        const u = e ? users(repo).get(e.userId) : null;
        if (!e || !u || u.status !== 'active') { sessions.noteAttempt(client, false); repo.record('security.enrollment.failed', { purpose, client }); throw new HttpError(401, 'this link is invalid, used or expired'); }
        if (purpose === 'recovery' && e.requireCode && !useRecoveryCode(repo, u.id, String(body.recoveryCode ?? ''))) {
          sessions.noteAttempt(client, false);
          repo.record('security.recovery.failed', { userId: u.id, client, reason: 'wrong recovery code' });
          throw new HttpError(401, 'the recovery code is wrong or used');
        }
        if (!consumeEnrollment(repo, e.id)) throw new HttpError(401, 'this link was used meanwhile');
        sessions.noteAttempt(client, true);
        if (purpose === 'recovery') {
          recoverUser(repo, u.id, { by: `recovery:${e.createdBy}`, enrollmentId: e.id, withCode: e.requireCode });
          sessions.revokeUser(u.id);
        }
        if (session) sessions.revoke(session.id);
        const c = sessions.create({ userId: u.id, keyId: null, kind: 'enroll', ip: client, agent, enrollPurpose: purpose });
        cookies.push(c.setCookie);
        repo.record('security.enrollment.started', { userId: u.id, purpose, sessionId: c.session.id, client });
        return json(200, { csrf: c.session.csrf, user: publicUser(u), purpose });
      }

      // --- everything else needs a session ------------------------------------------------------
      if (!session || !user) return json(401, { error: 'not signed in or session expired' });
      if (req.method === 'POST' && !sessions.csrfOk(session, req.headers['x-csrf-token'])) return json(403, { error: 'CSRF token missing or wrong' });
      if (!sessions.allow(session, 'all', 300)) return json(429, { error: 'too many requests' });
      const by = user.id;
      const ctx = { mgr, repo, user, session, body, url, req, sessions, by, need, stepUp, kick, origin: expected, access };

      /** @param {string} perm @param {string | null} [projectId] */
      function need(perm, projectId = null) {
        if (session?.kind !== 'full') throw new HttpError(403, 'finish registering your key first');
        if (!can(user, perm, projectId)) { repo.record('security.denied', { userId: user.id, perm, projectId, path }); throw new HttpError(403, `your role (${user.role}) may not do this`); }
      }
      /**
       * Uses the step-up for a critical action; without one the client must confirm with a key.
       * With `target` (the id of the approval, person, key, ...) the confirmation is bound to
       * exactly that object, not just to the kind of action.
       * @param {keyof typeof CRITICAL_ACTIONS} action @param {string} [target]
       */
      function stepUp(action, target) {
        if (action !== 'key.register' && activeCredentials(repo, user.id).length < 2) throw new HttpError(403, 'register a second (backup) key before critical actions', { needBackupKey: true });
        const t = target === undefined ? '' : String(target).slice(0, 120);
        if (!sessions.consumeStepUp(/** @type {any} */ (session), stepUpKey(action, t))) throw new HttpError(403, `confirm with your security key: ${CRITICAL_ACTIONS[action]}`, { stepUp: action, ...(t ? { stepUpTarget: t } : {}) });
        repo.record('security.critical', { userId: user.id, action, target: t || null, path });
      }

      if (req.method === 'POST' && path === '/api/auth/logout') {
        sessions.revoke(session.id);
        cookies.push(sessions.clearCookie());
        repo.record('security.logout', { userId: user.id, sessionId: session.id });
        return json(200, { ok: true });
      }

      // --- own keys -------------------------------------------------------------------------------
      if (req.method === 'POST' && path === '/api/auth/register/options') {
        if (session.kind === 'full') stepUp('key.register');
        const name = String(body.name ?? '').trim().slice(0, 60) || 'Sicherheitsschlüssel';
        return json(200, await webauthn().registrationOptions({ user, purpose: 'register', sessionId: session.id, data: { name } }));
      }
      if (req.method === 'POST' && path === '/api/auth/register/verify') {
        let r;
        try { r = await webauthn().verifyRegistration({ ceremonyId: body.ceremonyId, purpose: 'register', response: body.response, sessionId: session.id }); } catch (e) {
          repo.record('security.key.rejected', { userId: user.id, reason: msg(e) });
          throw new HttpError(400, `the key was not accepted: ${msg(e)}`);
        }
        if (r.userId !== user.id) throw new HttpError(400, 'this registration belongs to someone else');
        const key = addCredential(repo, user.id, { name: r.data?.name, ...r.credential }, { by });
        // After the first key of a person (setup, invitation, recovery): recovery codes, shown once.
        const codes = recoveryCodesLeft(users(repo).get(user.id)) === 0 ? newRecoveryCodes(repo, user.id, { by }) : null;
        return json(200, { key: publicCredential(key), keys: activeCredentials(repo, user.id).length, recoveryCodes: codes });
      }
      if (session.kind !== 'full') {
        if (req.method === 'GET' && path === '/api/auth/keys') return json(200, activeCredentials(repo, user.id).map(publicCredential));
        return json(403, { error: 'finish registering your keys, then sign in with one of them' });
      }
      if (req.method === 'POST' && path === '/api/auth/step-up/options') {
        const action = String(body.action ?? '');
        if (!Object.hasOwn(CRITICAL_ACTIONS, action)) throw new HttpError(400, 'unknown critical action');
        const target = body.target === undefined ? '' : String(body.target);
        if (target.length > 120 || !/^[A-Za-z0-9_.:-]*$/.test(target)) throw new HttpError(400, 'invalid target');
        if (!sessions.allow(session, 'stepup', 20)) return json(429, { error: 'too many confirmations; wait a minute' });
        return json(200, await webauthn().authenticationOptions({ userId: user.id, purpose: 'stepup', sessionId: session.id, data: { action, target } }));
      }
      if (req.method === 'POST' && path === '/api/auth/step-up/verify') {
        let r;
        try { r = await webauthn().verifyAuthentication({ ceremonyId: body.ceremonyId, purpose: 'stepup', response: body.response, sessionId: session.id }); } catch (e) {
          repo.record('security.stepup.failed', { userId: user.id, reason: msg(e) });
          throw new HttpError(401, `confirmation failed: ${msg(e)}`);
        }
        if (r.userId !== user.id) throw new HttpError(401, 'confirmation failed');
        sessions.grantStepUp(session, stepUpKey(r.data.action, r.data.target ?? ''));
        cookies.push(sessions.rotate(session));
        repo.record('security.stepup', { userId: user.id, keyId: r.keyId, action: r.data.action, target: r.data.target || null });
        return json(200, { ok: true, action: r.data.action, validSeconds: 120 });
      }
      if (req.method === 'GET' && path === '/api/auth/keys') return json(200, credentials(repo).list((c) => c.userId === user.id).map(publicCredential));
      if (req.method === 'POST' && path === '/api/auth/keys/test/options') {
        const k = credentials(repo).get(String(body.keyId ?? ''));
        if (!k || k.userId !== user.id) throw new HttpError(404, 'key not found');
        return json(200, await webauthn().authenticationOptions({ userId: user.id, purpose: 'keytest', credentialId: k.id, sessionId: session.id }));
      }
      if (req.method === 'POST' && path === '/api/auth/keys/test/verify') {
        let r;
        try { r = await webauthn().verifyAuthentication({ ceremonyId: body.ceremonyId, purpose: 'keytest', response: body.response, sessionId: session.id, test: true }); } catch (e) {
          repo.record('security.key.test_failed', { userId: user.id, reason: msg(e) });
          throw new HttpError(400, `the key test failed: ${msg(e)}`);
        }
        repo.record('security.key.tested', { userId: user.id, keyId: r.keyId });
        return json(200, { ok: true, key: publicCredential(credentials(repo).get(r.keyId)) });
      }
      const keyRoute = /^\/api\/auth\/keys\/([a-z0-9_-]+)\/(rename|revoke)$/.exec(path);
      if (req.method === 'POST' && keyRoute) {
        const k = credentials(repo).get(keyRoute[1]);
        if (!k) throw new HttpError(404, 'key not found');
        const own = k.userId === user.id;
        if (!own) need('admin');
        if (keyRoute[2] === 'rename') { const out = renameCredential(repo, k.id, String(body.name ?? '')); repo.record('security.key.renamed', { userId: k.userId, keyId: k.id, by }); return json(200, publicCredential(out)); }
        stepUp('key.revoke', k.id);
        const out = revokeCredential(repo, k.id, { by, reason: String(body.reason ?? '').slice(0, 200) || undefined });
        const ended = sessions.revokeKey(k.id);
        return json(200, { key: publicCredential(out), sessionsEnded: ended });
      }
      if (req.method === 'POST' && path === '/api/auth/recovery-codes') {
        stepUp('recovery.codes');
        return json(200, { recoveryCodes: newRecoveryCodes(repo, user.id, { by }) });
      }
      if (req.method === 'GET' && path === '/api/auth/sessions') {
        return json(200, sessions.list(can(user, 'admin') ? null : user.id).map((x) => ({ ...x, name: users(repo).get(x.userId)?.name ?? x.userId, current: x.id === session.id })));
      }
      const sessRoute = /^\/api\/auth\/sessions\/([a-f0-9]{16}|others)\/revoke$/.exec(path);
      if (req.method === 'POST' && sessRoute) {
        if (sessRoute[1] === 'others') { const n = sessions.revokeUser(user.id, session.id); repo.record('security.session.revoked', { userId: user.id, count: n, by }); return json(200, { ended: n }); }
        const target = sessions.list().find((x) => x.id === sessRoute[1]);
        if (!target) throw new HttpError(404, 'session not found');
        if (target.userId !== user.id) { need('admin'); stepUp('session.revoke', target.id); }
        sessions.revoke(target.id);
        if (target.id === session.id) cookies.push(sessions.clearCookie());
        repo.record('security.session.revoked', { userId: target.userId, sessionId: target.id, by });
        return json(200, { ended: 1 });
      }

      // --- administration (owner) ---------------------------------------------------------------
      if (path.startsWith('/api/admin/')) {
        need('admin');
        const [, , , a, id, action] = path.split('/');
        if (req.method === 'GET' && a === 'users' && !id) {
          return json(200, users(repo).list().map((u) => ({ ...publicUser(u), keys: credentials(repo).list((c) => c.userId === u.id).map(publicCredential) })));
        }
        if (req.method === 'POST' && a === 'users' && !id) {
          const role = String(body.role ?? '');
          if (!ROLES.includes(/** @type {any} */ (role))) throw new HttpError(400, `role must be one of ${ROLES.join(', ')}`);
          stepUp('user.create');
          const u = createUser(repo, { name: String(body.name ?? ''), role, projects: Array.isArray(body.projects) ? body.projects : null }, { by });
          const { token, enrollment } = createEnrollment(repo, { userId: u.id, purpose: 'register', ttlMinutes: INVITE_MINUTES }, { by });
          return json(200, { user: publicUser(u), link: `${expected}/#setup=${token}`, expiresAt: enrollment.expiresAt });
        }
        if (req.method === 'POST' && a === 'users' && id && action === 'change') {
          if (!users(repo).get(id)) throw new HttpError(404, 'user not found');
          stepUp('user.change', id);
          const patch = { ...(body.role !== undefined ? { role: String(body.role) } : {}), ...(body.status !== undefined ? { status: /** @type {any} */ (String(body.status)) } : {}), ...(body.projects !== undefined ? { projects: Array.isArray(body.projects) ? body.projects.map(String) : null } : {}) };
          const u = changeUser(repo, id, patch, { by });
          if (u.status !== 'active') sessions.revokeUser(id);
          return json(200, publicUser(u));
        }
        if (req.method === 'POST' && a === 'users' && id && action === 'invite') {
          if (!users(repo).get(id)) throw new HttpError(404, 'user not found');
          stepUp('user.change', id);
          const { token, enrollment } = createEnrollment(repo, { userId: id, purpose: 'register', ttlMinutes: INVITE_MINUTES }, { by });
          return json(200, { link: `${expected}/#setup=${token}`, expiresAt: enrollment.expiresAt });
        }
        if (req.method === 'GET' && a === 'audit') {
          const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') ?? 300) || 300));
          return json(200, repo.events({ type: /^security\./, limit }).reverse());
        }
        { const r = await extraRoutes({ ...ctx, admin: true }); if (r !== undefined) return json(r.status ?? 200, r.body); }
        return json(404, { error: 'not found' });
      }

      { const r = await extraRoutes(ctx); if (r !== undefined) { if (req.method === 'POST') repo.record('control.action', { userId: user.id, path: path.slice(0, 120) }); return json(r.status ?? 200, r.body); } }
      const out = await appRoutes(ctx);
      if (out === undefined) return json(404, { error: 'not found' });
      if (req.method === 'POST') repo.record('control.action', { userId: user.id, path: path.slice(0, 120) });
      return json(200, out);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.message, ...err.extra });
      const st = /** @type {any} */ (err)?.status;
      return json(st === 404 ? 404 : 400, { error: msg(err) });
    }
  });

  return {
    server,
    sessions,
    access,
    secrets,
    cloud,
    get webauthn() { return webauthn(); },
    kick,
    /** Starts the background scheduler loop. @param {number} [ms] */
    startLoop(ms = o.tickMs ?? 3000) { if (!timer) { timer = setInterval(kick, ms); timer.unref?.(); } },
    stopLoop() { if (timer) clearInterval(timer); timer = null; },
    /** Whether a scheduler pass is running (tests wait on it). */
    get busy() { return ticking || mgr.scheduler.live.size > 0; },
  };
}

/** The Phase 2 routes, each with the permission it needs. @param {any} c */
async function appRoutes(c) {
  const { mgr, repo, req, url, body, by, need, stepUp, kick, sessions, session, user, access } = c;
  const [, , a, id, action] = url.pathname.split('/');
  const GET = req.method === 'GET';
  const POST = req.method === 'POST';
  const regOpts = { by, env: mgr.env, centralDir: mgr.dir, projectsRoot: access.projectsRoot, serverMode: access.publicOrigin !== null };
  // People limited to projects see and touch only those (checked here, on the server).
  const scope = projectScope(user);
  const inScope = (/** @type {string | null | undefined} */ pid) => !scope || (typeof pid === 'string' && scope.includes(pid));
  const needScope = (/** @type {string | null | undefined} */ pid) => { if (!inScope(pid)) { repo.record('security.denied', { userId: user.id, perm: 'project-scope', projectId: pid ?? null }); throw new HttpError(403, 'this belongs to a project you are not assigned to'); } };

  if (GET && a === 'state') { need('view'); return { ...scopeOverview(overview(mgr), inScope, scope !== null), me: { ...publicUser(user), permissions: permissionsOf(user) } }; }

  // --- chat ---------------------------------------------------------------------------------
  if (POST && a === 'chat') {
    need('chat');
    if (!sessions.allow(session, 'chat', 20)) throw new HttpError(429, 'too many chat messages; wait a minute');
    const r = await chat(mgr, String(body.text ?? ''), { conversationId: body.conversationId ? String(body.conversationId) : undefined, by });
    kick();
    return r;
  }
  if (GET && a === 'conversations' && id) {
    need('view');
    if (scope) needScope(null); // conversations span projects
    const conv = repo.collection('conversations').get(id);
    if (!conv) throw new HttpError(404, 'not found');
    return conv;
  }

  // --- projects -----------------------------------------------------------------------------
  if (a === 'projects') {
    if (POST && !id) { need('project.manage'); return registerProject(repo, pick(body, ['name', 'id', 'description', 'path', 'repoUrl', 'defaultBranch', 'instructions', 'permissions', 'managerConfig']), regOpts); }
    const p = id ? repo.collection('projects').get(id) : null;
    if (!p) throw new HttpError(404, 'project not found');
    if (GET && !action) { need('view', id); return projectDetail(mgr, p); }
    if (POST && action === 'edit') { need('project.manage', id); return editProject(repo, id, body.patch ?? {}, regOpts); }
    if (POST && action === 'pause') { need('project.manage', id); return setProjectStatus(repo, id, 'paused', { by }); }
    if (POST && action === 'resume') { need('project.manage', id); const r = setProjectStatus(repo, id, 'active', { by }); kick(); return r; }
    if (POST && action === 'remove') {
      need('admin');
      if (body.confirm !== id) throw new HttpError(400, `to remove, send confirm: "${id}"`);
      stepUp('project.remove', id);
      return removeProject(repo, id, { by });
    }
  }

  // --- tasks --------------------------------------------------------------------------------
  if (a === 'tasks' && id) {
    const t = repo.collection('tasks').get(id);
    if (!t) throw new HttpError(404, 'task not found');
    if (GET && !action) { need('view'); needScope(t.projectId); return { task: t, children: children(repo, id), executions: repo.collection('executions').list((/** @type {any} */ e) => e.taskId === id) }; }
    if (POST && ['cancel', 'pause', 'resume', 'retry'].includes(action)) {
      need('task.control', t.projectId);
      const n = mgr.scheduler[action](id, { by });
      kick();
      return { changed: n };
    }
  }
  if (POST && a === 'stop-all') { need('task.control'); return { cancelled: mgr.scheduler.stopAll({ by }) }; }

  // --- approvals ----------------------------------------------------------------------------
  if (POST && a === 'approvals' && id) {
    const ap = repo.collection('approvals').get(id);
    if (!ap) throw new HttpError(404, 'approval not found');
    need('approval.decide', ap.action?.projectId ?? null);
    const decision = String(body.decision ?? '');
    if (decision === 'approve' && isCriticalApproval(ap)) { need('admin'); stepUp('approval.critical', id); }
    const r = decideUnderPolicy(mgr, id, decision, { by, comment: body.comment === undefined ? undefined : String(body.comment).slice(0, 2000) });
    kick();
    return r;
  }

  // --- memory -------------------------------------------------------------------------------
  if (a === 'memory') {
    if (GET && !id) {
      need('view');
      const q = url.searchParams;
      if (scope) needScope(q.get('projectId'));
      return search(repo, { role: 'user' }, q.get('q') ?? '', { scope: scope ? 'project' : q.get('scope') || undefined, projectId: q.get('projectId') || undefined, kind: q.get('kind') || undefined, limit: 100, includeExecution: q.get('execution') === '1' });
    }
    if (POST && !id) { need('memory.write', body.projectId ?? null); return remember(repo, { role: 'user' }, { scope: body.scope, projectId: body.projectId ?? null, kind: String(body.kind ?? 'note'), text: String(body.text ?? ''), tags: Array.isArray(body.tags) ? body.tags.map(String) : [], source: 'user', confidence: 'confirmed' }); }
    const item = id ? repo.collection('memory').get(id) : null;
    if (POST && action === 'correct') { need('memory.write', item?.projectId ?? null); return correct(repo, id, String(body.text ?? '')); }
    if (POST && action === 'forget') { need('memory.write', item?.projectId ?? null); return forget(repo, id); }
  }
  if (POST && a === 'grants' && !id) { need('project.manage', String(body.from)); need('project.manage', String(body.to)); return grantCrossProject(repo, { from: String(body.from), to: String(body.to), hours: body.hours === undefined ? undefined : Number(body.hours), reason: String(body.reason ?? '') }); }
  if (POST && a === 'grants' && action === 'revoke') { const g = repo.collection('grants').get(id); need('project.manage', g?.from ?? null); need('project.manage', g?.to ?? null); return revokeGrant(repo, id); }

  // --- logs, notifications, providers --------------------------------------------------------
  if (GET && a === 'logs') {
    need('view');
    const q = url.searchParams;
    const limit = Math.min(500, Math.max(1, Number(q.get('limit') ?? 200) || 200));
    const type = q.get('type');
    const projectId = q.get('projectId');
    if (scope) needScope(projectId);
    return repo.events({ type: type ? new RegExp(`^${type.replace(/[^a-z._-]/gi, '')}`) : undefined, filter: projectId ? (/** @type {any} */ r) => r.projectId === projectId : undefined, limit }).reverse();
  }
  if (POST && a === 'notifications' && action === 'read') { need('view'); needScope(repo.collection('notifications').get(id)?.projectId); return repo.collection('notifications').update(id, (/** @type {any} */ n) => ({ ...n, read: true })); }
  if (POST && a === 'notifications' && id === 'read-all') {
    need('view');
    for (const n of repo.collection('notifications').list((/** @type {any} */ x) => !x.read && inScope(x.projectId))) repo.collection('notifications').update(n.id, (/** @type {any} */ x) => ({ ...x, read: true }));
    return { ok: true };
  }
  if (POST && a === 'providers' && action === 'check') {
    need('provider.check');
    if (!sessions.allow(session, 'check', 10)) throw new HttpError(429, 'too many checks; wait a minute');
    return await checkAccount(mgr.settings.ai, id, { env: mgr.env, store: openStore(repo.dir), factories: mgr.factories });
  }
  return undefined;
}

/** @param {any} user */
function permissionsOf(user) {
  // '*' = in some project: a limited person still sees what they may do in their projects.
  return ['view', 'chat', 'task.control', 'memory.write', 'approval.decide', 'project.manage', 'provider.check', 'cloud.run', 'admin'].filter((p) => can(user, p, projectScope(user) && !['chat', 'admin', 'provider.check'].includes(p) ? '*' : null));
}

/**
 * The overview for a person limited to projects: only their projects' entries; nothing that
 * spans projects (conversations, the access text of other projects).
 * @param {any} ov @param {(pid: any) => boolean} inScope @param {boolean} limited
 */
function scopeOverview(ov, inScope, limited) {
  if (!limited) return ov;
  /** @param {any} t @returns {any} */
  const keep = (t) => ({ ...t, children: (t.children ?? []).filter((/** @type {any} */ c) => inScope(c.projectId)).map(keep) });
  const objectives = ov.tasks.objectives.map(keep).filter((/** @type {any} */ o) => o.children.length);
  return {
    ...ov,
    projects: ov.projects.filter((/** @type {any} */ p) => inScope(p.id)),
    access: ov.access.filter((/** @type {any} */ p) => inScope(p.id)),
    accessText: '',
    tasks: (() => {
      const perProject = Object.fromEntries(Object.entries(ov.tasks.perProject).filter(([k]) => inScope(k)));
      /** @type {Record<string, number>} */
      const counts = Object.fromEntries(Object.keys(ov.tasks.counts).map((k) => [k, 0]));
      for (const per of Object.values(perProject)) for (const [k, n] of Object.entries(/** @type {Record<string, number>} */ (per))) counts[k] = (counts[k] ?? 0) + n;
      return { objectives, counts, perProject, total: Object.values(counts).reduce((x, y) => x + y, 0) };
    })(),
    approvals: ov.approvals.filter((/** @type {any} */ x) => inScope(x.action?.projectId ?? x.projectId)),
    notifications: ov.notifications.filter((/** @type {any} */ n) => inScope(n.projectId)),
    executions: ov.executions.filter((/** @type {any} */ e) => inScope(e.projectId)),
    conversations: [],
    live: [],
  };
}

/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/** @param {Record<string, any>} o @param {string[]} keys */
function pick(o, keys) {
  /** @type {Record<string, any>} */
  const r = {};
  for (const k of keys) if (o[k] !== undefined) r[k] = o[k];
  return r;
}

/** Project view: registry entry, tasks, executions, memory and the Phase 1 AI state. @param {any} mgr @param {any} p */
function projectDetail(mgr, p) {
  const repo = mgr.repo;
  /** @type {any} */
  let ai = null;
  if (p.location.type === 'local') {
    try {
      const snap = snapshot(openContext(p.location.path, { env: mgr.env }));
      ai = { configSource: snap.configSource, harnessVersion: snap.harnessVersion, providers: snap.providers, agents: snap.agents };
    } catch (e) { ai = { error: e instanceof Error ? e.message.slice(0, 200) : String(e) }; }
  }
  return {
    project: p,
    tasks: repo.collection('tasks').list((/** @type {any} */ t) => t.projectId === p.id).reverse().slice(0, 100),
    executions: repo.collection('executions').list((/** @type {any} */ e) => e.projectId === p.id).reverse().slice(0, 50).map((/** @type {any} */ e) => ({ id: e.id, taskId: e.taskId, specialist: e.specialist, provider: e.provider, model: e.model, ok: e.ok, verification: e.verification?.status, startedAt: e.startedAt })),
    memory: search(repo, { role: 'user' }, '', { projectId: p.id, scope: 'project', limit: 50 }),
    approvals: repo.collection('approvals').list((/** @type {any} */ x) => x.explanation?.project === p.id).reverse().slice(0, 50),
    ai,
  };
}

export { HttpError };
