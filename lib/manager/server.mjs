// @ts-check
/**
 * The Control Center of the Central AI Manager: a local web UI and its JSON API.
 *
 * Security (see docs/central-manager.md, "Sicherheitsmodell"):
 * - listens on 127.0.0.1 only; Host and Origin are checked (no DNS rebinding, no cross-site use);
 * - every /api/ call but login needs a session (passphrase login, Bearer token, never a cookie,
 *   so no CSRF); sessions expire idle and absolutely; failed logins are throttled;
 * - JSON only, 64 KiB body limit, per-session rate limits (chat separately);
 * - strict CSP, no inline script, the page renders data with textContent only;
 * - responses never contain a credential (the repository scrubs every record; provider
 *   accounts show states, never values).
 *
 * A background loop ticks the scheduler so work proceeds while the UI is open.
 */
import { createServer } from 'node:http';
import { INDEX_HTML, APP_CSS, APP_JS } from './ui.mjs';
import { createAuth, hasPassphrase } from './auth.mjs';
import { chat, overview, checkAccount, decideUnderPolicy, search } from './central.mjs';
import { correct, forget, grantCrossProject, remember, revokeGrant } from './memory.mjs';
import { editProject, registerProject, removeProject, setProjectStatus } from './registry.mjs';
import { children } from './tasks.mjs';
import { openStore } from '../store.mjs';
import { openContext, snapshot } from '../control.mjs';

const HEADERS = Object.freeze({
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cache-control': 'no-store',
  'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin',
});
const BODY_LIMIT = 65_536;
const USER = 'user';

/**
 * @param {any} mgr an opened manager (central.mjs openManager)
 * @param {{ tickMs?: number, now?: () => number, onError?: (e: unknown) => void }} [o]
 */
export function createManagerServer(mgr, o = {}) {
  const s = mgr.settings.manager;
  const auth = createAuth({ dir: mgr.dir, idleMinutes: s.sessionIdleMinutes, maxHours: s.sessionMaxHours, now: o.now });
  const regOpts = { by: USER, env: mgr.env, centralDir: mgr.dir };
  let ticking = false;
  /** @type {any} */
  let timer = null;

  /** One scheduler pass in the background; never two at once. */
  function kick() {
    if (ticking) return;
    ticking = true;
    mgr.scheduler.tick().catch((/** @type {unknown} */ e) => { mgr.repo.record('scheduler.error', { error: String(e instanceof Error ? e.message : e).slice(0, 300) }); o.onError?.(e); }).finally(() => { ticking = false; });
  }

  const server = createServer(async (req, res) => {
    /** @param {number} code @param {string} type @param {string} body */
    const send = (code, type, body) => { res.writeHead(code, { ...HEADERS, 'content-type': type }); res.end(body); };
    const json = (/** @type {number} */ code, /** @type {unknown} */ v) => send(code, 'application/json; charset=utf-8', JSON.stringify(v));
    try {
      const addr = /** @type {any} */ (server.address());
      const hosts = [`127.0.0.1:${addr.port}`, `localhost:${addr.port}`];
      if (!hosts.includes(String(req.headers.host))) return json(421, { error: 'wrong host' });
      const origin = req.headers.origin;
      if (origin !== undefined && !hosts.map((h) => `http://${h}`).includes(origin)) return json(403, { error: 'wrong origin' });
      const fetchSite = req.headers['sec-fetch-site'];
      if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') return json(403, { error: 'cross-site request' });
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      if (req.method === 'GET' && url.pathname === '/') return send(200, 'text/html; charset=utf-8', INDEX_HTML);
      if (req.method === 'GET' && url.pathname === '/app.js') return send(200, 'text/javascript; charset=utf-8', APP_JS);
      if (req.method === 'GET' && url.pathname === '/app.css') return send(200, 'text/css; charset=utf-8', APP_CSS);
      if (!url.pathname.startsWith('/api/')) return json(404, { error: 'not found' });

      /** @type {any} */
      let body = {};
      if (req.method === 'POST') {
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return json(415, { error: 'JSON only' });
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > BODY_LIMIT) return json(413, { error: 'too large' }); }
        if (raw) { try { body = JSON.parse(raw); } catch { return json(400, { error: 'invalid JSON' }); } }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'a JSON object is expected' });
      } else if (req.method !== 'GET') return json(405, { error: 'method not allowed' });

      if (req.method === 'POST' && url.pathname === '/api/login') {
        const r = await auth.login(String(body.passphrase ?? ''));
        mgr.repo.record('auth.login', { ok: r.ok, reason: r.ok ? null : r.error });
        if (!r.ok) return json(r.retryAfterMs ? 429 : 401, { error: r.error, retryAfterMs: r.retryAfterMs ?? null });
        return json(200, { token: r.token, expiresAt: r.expiresAt });
      }
      if (req.method === 'GET' && url.pathname === '/api/setup') return json(200, { passphraseSet: hasPassphrase(mgr.dir) });

      const session = auth.session(req.headers.authorization);
      if (!session) return json(401, { error: 'not logged in or session expired' });
      if (!auth.allow(session, 'all', 300)) return json(429, { error: 'too many requests' });
      const parts = url.pathname.split('/').filter(Boolean).slice(1); // without "api"
      const [a, id, action] = parts;
      const by = USER;

      if (req.method === 'POST' && a === 'logout') { auth.logout(req.headers.authorization); return json(200, { ok: true }); }
      if (req.method === 'GET' && a === 'state') return json(200, overview(mgr));

      // --- chat -------------------------------------------------------------
      if (req.method === 'POST' && a === 'chat') {
        if (!auth.allow(session, 'chat', 20)) return json(429, { error: 'too many chat messages; wait a minute' });
        const r = await chat(mgr, String(body.text ?? ''), { conversationId: body.conversationId ? String(body.conversationId) : undefined, by });
        kick();
        return json(200, r);
      }
      if (req.method === 'GET' && a === 'conversations' && id) {
        const c = mgr.repo.collection('conversations').get(id);
        return c ? json(200, c) : json(404, { error: 'not found' });
      }

      // --- projects ---------------------------------------------------------
      if (a === 'projects') {
        if (req.method === 'POST' && !id) return json(200, registerProject(mgr.repo, pick(body, ['name', 'id', 'description', 'path', 'repoUrl', 'defaultBranch', 'instructions', 'permissions', 'managerConfig']), regOpts));
        const p = id ? mgr.repo.collection('projects').get(id) : null;
        if (!p) return json(404, { error: 'project not found' });
        if (req.method === 'GET' && !action) return json(200, projectDetail(mgr, p));
        if (req.method === 'POST' && action === 'edit') return json(200, editProject(mgr.repo, id, body.patch ?? {}, regOpts));
        if (req.method === 'POST' && action === 'pause') return json(200, setProjectStatus(mgr.repo, id, 'paused', { by }));
        if (req.method === 'POST' && action === 'resume') { const r = setProjectStatus(mgr.repo, id, 'active', { by }); kick(); return json(200, r); }
        if (req.method === 'POST' && action === 'remove') {
          if (body.confirm !== id) return json(400, { error: `to remove, send confirm: "${id}"` });
          return json(200, removeProject(mgr.repo, id, { by }));
        }
      }

      // --- tasks ------------------------------------------------------------
      if (a === 'tasks' && id) {
        const t = mgr.repo.collection('tasks').get(id);
        if (!t) return json(404, { error: 'task not found' });
        if (req.method === 'GET' && !action) return json(200, { task: t, children: children(mgr.repo, id), executions: mgr.repo.collection('executions').list((/** @type {any} */ e) => e.taskId === id) });
        if (req.method === 'POST' && ['cancel', 'pause', 'resume', 'retry'].includes(action)) {
          const n = mgr.scheduler[action](id, { by });
          kick();
          return json(200, { changed: n });
        }
      }
      if (req.method === 'POST' && a === 'stop-all') return json(200, { cancelled: mgr.scheduler.stopAll({ by }) });

      // --- approvals --------------------------------------------------------
      if (req.method === 'POST' && a === 'approvals' && id) {
        const r = decideUnderPolicy(mgr, id, String(body.decision ?? ''), { by, comment: body.comment === undefined ? undefined : String(body.comment).slice(0, 2000) });
        kick();
        return json(200, r);
      }

      // --- memory -----------------------------------------------------------
      if (a === 'memory') {
        if (req.method === 'GET' && !id) {
          const q = url.searchParams;
          return json(200, search(mgr.repo, { role: 'user' }, q.get('q') ?? '', { scope: q.get('scope') || undefined, projectId: q.get('projectId') || undefined, kind: q.get('kind') || undefined, limit: 100, includeExecution: q.get('execution') === '1' }));
        }
        if (req.method === 'POST' && !id) return json(200, remember(mgr.repo, { role: 'user' }, { scope: body.scope, projectId: body.projectId ?? null, kind: String(body.kind ?? 'note'), text: String(body.text ?? ''), tags: Array.isArray(body.tags) ? body.tags.map(String) : [], source: 'user', confidence: 'confirmed' }));
        if (req.method === 'POST' && action === 'correct') return json(200, correct(mgr.repo, id, String(body.text ?? '')));
        if (req.method === 'POST' && action === 'forget') return json(200, forget(mgr.repo, id));
      }
      if (req.method === 'POST' && a === 'grants' && !id) return json(200, grantCrossProject(mgr.repo, { from: String(body.from), to: String(body.to), hours: body.hours === undefined ? undefined : Number(body.hours), reason: String(body.reason ?? '') }));
      if (req.method === 'POST' && a === 'grants' && action === 'revoke') return json(200, revokeGrant(mgr.repo, id));

      // --- logs, notifications, providers ----------------------------------
      if (req.method === 'GET' && a === 'logs') {
        const q = url.searchParams;
        const limit = Math.min(500, Math.max(1, Number(q.get('limit') ?? 200) || 200));
        const type = q.get('type');
        const projectId = q.get('projectId');
        return json(200, mgr.repo.events({ type: type ? new RegExp(`^${type.replace(/[^a-z._-]/gi, '')}`) : undefined, filter: projectId ? (/** @type {any} */ r) => r.projectId === projectId : undefined, limit }).reverse());
      }
      if (req.method === 'POST' && a === 'notifications' && action === 'read') return json(200, mgr.repo.collection('notifications').update(id, (/** @type {any} */ n) => ({ ...n, read: true })));
      if (req.method === 'POST' && a === 'notifications' && id === 'read-all') {
        for (const n of mgr.repo.collection('notifications').list((/** @type {any} */ x) => !x.read)) mgr.repo.collection('notifications').update(n.id, (/** @type {any} */ x) => ({ ...x, read: true }));
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && a === 'providers' && action === 'check') {
        if (!auth.allow(session, 'check', 10)) return json(429, { error: 'too many checks; wait a minute' });
        return json(200, await checkAccount(mgr.settings.ai, id, { env: mgr.env, store: openStore(mgr.repo.dir), factories: mgr.factories }));
      }
      return json(404, { error: 'not found' });
    } catch (err) {
      return json(400, { error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500) });
    }
  });

  return {
    server,
    auth,
    kick,
    /** Starts the background scheduler loop. @param {number} [ms] */
    startLoop(ms = o.tickMs ?? 3000) { if (!timer) { timer = setInterval(kick, ms); timer.unref?.(); } },
    stopLoop() { if (timer) clearInterval(timer); timer = null; },
    /** Whether a scheduler pass is running (tests wait on it). */
    get busy() { return ticking || mgr.scheduler.live.size > 0; },
  };
}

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
