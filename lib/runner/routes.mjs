// @ts-check
/**
 * HTTP routes of the runner protocol.
 *
 *   POST /runner/v1/register          { runnerId, token, publicKey, info }   one-time token
 *   POST /runner/v1/challenge         { runnerId }                           → { nonce }
 *   POST /runner/v1/token             { runnerId, nonce, signature }         → { token, expiresInMs }
 *   POST /runner/v1/jobs/next         Bearer, { waitMs }                     → { job | null }
 *   POST /runner/v1/jobs/:id/log      Bearer, { lines }                      → { cancel }
 *   POST /runner/v1/jobs/:id/result   Bearer, { ok, exitCode, output, summary, pushed, error }
 *
 * These routes accept only a runner bearer token: a Control Center cookie is ignored here, and a
 * runner token is ignored on /api/*. JSON only, small bodies, failed authentications throttled
 * per client address.
 *
 * Owner routes (Control Center, WebAuthn step-up):
 *   GET  /api/admin/runners                 list
 *   POST /api/admin/runners                 { name, kind, projects } → one-time token   step-up runner.register
 *   POST /api/admin/runners/:id/revoke                                                   step-up runner.revoke
 */

const BODY_LIMIT = 256 * 1024;

/**
 * @param {{ hub: import('./hub.mjs').RunnerHub, sessions: any }} c
 * @returns {(req: import('node:http').IncomingMessage, url: URL, client: string, json: (code: number, v: unknown) => void) => Promise<void>}
 */
export function runnerApi(c) {
  return async (req, url, client, json) => {
    if (req.method !== 'POST') return json(405, { error: 'POST only' });
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return json(415, { error: 'JSON only' });
    // A valid runner token is never throttled; everything else is, per client address.
    const runner = c.hub.authenticate(req.headers.authorization);
    const wait = runner ? 0 : c.sessions.throttled(`runner:${client}`);
    if (wait) return json(429, { error: 'too many failed attempts', retryAfterMs: wait });
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > BODY_LIMIT) return json(413, { error: 'too large' }); }
    /** @type {any} */
    let body;
    try { body = raw ? JSON.parse(raw) : {}; } catch { return json(400, { error: 'invalid JSON' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'a JSON object is expected' });
    const p = url.pathname.split('/').slice(3); // after "", "runner", "v1"
    const fail = (/** @type {any} */ e) => {
      const st = Number(e?.status) || 400;
      if (st === 403) c.sessions.noteAttempt(`runner:${client}`, false);
      return json(st, { error: e instanceof Error ? e.message : String(e) });
    };
    try {
      if (p[0] === 'register' && p.length === 1) return json(200, c.hub.register(body));
      if (p[0] === 'challenge' && p.length === 1) {
        if (!c.sessions.allowClient(client, 'runner-challenge', 30)) return json(429, { error: 'too many challenges; wait a minute' });
        return json(200, c.hub.challenge(String(body.runnerId ?? '')));
      }
      if (p[0] === 'token' && p.length === 1) { const t = c.hub.issueToken(body); c.sessions.noteAttempt(`runner:${client}`, true); return json(200, t); }
      if (!runner) { c.sessions.noteAttempt(`runner:${client}`, false); return json(401, { error: 'runner token missing, expired or revoked' }); }
      if (p[0] === 'jobs' && p[1] === 'next' && p.length === 2) return json(200, { job: await c.hub.next(runner, Number(body.waitMs ?? 20_000)) });
      if (p[0] === 'jobs' && p[2] === 'log' && p.length === 3) return json(200, c.hub.log(runner, p[1], body.lines));
      if (p[0] === 'jobs' && p[2] === 'result' && p.length === 3) { c.hub.finish(runner, p[1], body); return json(200, { ok: true }); }
      return json(404, { error: 'not found' });
    } catch (e) {
      return fail(e);
    }
  };
}

/**
 * Owner routes, called by server.mjs with the admin context.
 * @param {{ hub: import('./hub.mjs').RunnerHub }} c
 */
export function runnerAdminRoutes(c) {
  /** @param {any} ctx */
  return async (ctx) => {
    if (!ctx.admin) return undefined;
    const parts = ctx.url.pathname.split('/').slice(3); // after "", "api", "admin"
    if (parts[0] !== 'runners') return undefined;
    const [, id, action] = parts;
    if (ctx.req.method === 'GET' && !id) return { body: c.hub.list() };
    if (ctx.req.method === 'POST' && !id) {
      const kind = String(ctx.body.kind ?? '');
      const projects = Array.isArray(ctx.body.projects) ? ctx.body.projects.map(String) : null;
      // Validate before asking for the key, so a typo does not cost a touch.
      if (!['sandbox', 'local'].includes(kind)) throw new Error('runner kind: sandbox or local');
      ctx.stepUp('runner.register');
      const r = c.hub.issueRegistration({ name: String(ctx.body.name ?? ''), kind, projects }, { by: ctx.by });
      const origin = ctx.origin ?? '';
      return { body: { ...r, command: `node bin/runner.mjs register --url ${origin} --runner ${r.runnerId} --token ${r.token}` } };
    }
    if (ctx.req.method === 'POST' && id && action === 'revoke') { ctx.stepUp('runner.revoke', id); return { body: c.hub.revoke(id, { by: ctx.by }) }; }
    return undefined;
  };
}
