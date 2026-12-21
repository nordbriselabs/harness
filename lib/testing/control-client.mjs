// @ts-check
/**
 * Test client for the Control Center: a browser stand-in with a cookie jar, the CSRF header,
 * the exact Origin, and software security keys (soft-authenticator.mjs). Test-only.
 */
import { request } from 'node:http';
import { createSoftAuthenticator } from './soft-authenticator.mjs';
import { createEnrollment, createUser } from '../manager/identity.mjs';

/**
 * Raw HTTP call to 127.0.0.1:port with any headers (no cookie handling).
 * @param {number} port @param {string} method @param {string} p @param {{ body?: any, raw?: string, headers?: Record<string, string> }} [o]
 * @returns {Promise<{ status: number, headers: import('node:http').IncomingHttpHeaders, text: string, json: any }>}
 */
export function rawCall(port, method, p, o = {}) {
  return new Promise((resolve, reject) => {
    const body = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
    const req = request({ host: '127.0.0.1', port, method, path: p, headers: { host: `localhost:${port}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.headers ?? {}) } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch { /* html or js */ } resolve({ status: res.statusCode ?? 0, headers: res.headers, text: data, json }); });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * @param {{ port: number, origin?: string, host?: string }} o
 */
export function createClient(o) {
  const origin = o.origin ?? `http://localhost:${o.port}`;
  const host = o.host ?? new URL(origin).host;
  /** @type {Record<string, string>} */
  const jar = {};
  const c = {
    origin,
    csrf: /** @type {string | null} */ (null),
    jar,
    /** Steps up automatically with this key when the server asks (like the UI). @type {any} */
    stepUpKey: null,
    /** Set-Cookie lines of the last response. @type {string[]} */
    lastSetCookie: [],
    /**
     * @param {string} method @param {string} p @param {any} [body] @param {{ headers?: Record<string, string>, noCsrf?: boolean, noStepUp?: boolean }} [x]
     * @returns {Promise<{ status: number, headers: any, text: string, json: any }>}
     */
    async call(method, p, body, x = {}) {
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      const headers = { host, ...(cookie ? { cookie } : {}), ...(method === 'POST' ? { origin, ...(c.csrf && !x.noCsrf ? { 'x-csrf-token': c.csrf } : {}) } : {}), ...(x.headers ?? {}) };
      const r = await rawCall(o.port, method, p, { body: method === 'POST' ? (body ?? {}) : undefined, headers });
      const set = /** @type {string[] | undefined} */ (r.headers['set-cookie']) ?? [];
      c.lastSetCookie = set;
      for (const line of set) {
        const [kv] = line.split(';');
        const i = kv.indexOf('=');
        const k = kv.slice(0, i); const v = kv.slice(i + 1);
        if (/Max-Age=0/.test(line) || !v) delete jar[k]; else jar[k] = v;
      }
      if (r.status === 403 && r.json?.stepUp && c.stepUpKey && !x.noStepUp) {
        await c.stepUp(r.json.stepUp, c.stepUpKey, r.json.stepUpTarget);
        return c.call(method, p, body, { ...x, noStepUp: true });
      }
      return r;
    },
    /** @param {string} action @param {any} key @param {string} [target] */
    async stepUp(action, key, target) {
      const opt = await c.call('POST', '/api/auth/step-up/options', { action, ...(target ? { target } : {}) }, { noStepUp: true });
      if (opt.status !== 200) throw new Error(`step-up options: ${opt.status} ${opt.text}`);
      const v = await c.call('POST', '/api/auth/step-up/verify', { ceremonyId: opt.json.ceremonyId, response: key.get(opt.json.options, { origin }) }, { noStepUp: true });
      if (v.status !== 200) throw new Error(`step-up verify: ${v.status} ${v.text}`);
      return v;
    },
    /** Registers a new key in the current (enroll or stepped-up) session. @param {any} key @param {string} name */
    async register(key, name) {
      const opt = await c.call('POST', '/api/auth/register/options', { name });
      if (opt.status !== 200) return opt;
      return c.call('POST', '/api/auth/register/verify', { ceremonyId: opt.json.ceremonyId, response: key.create(opt.json.options, { origin }) });
    },
    /** @param {string} name @param {any} key @param {{ tamper?: (resp: any) => any }} [x] */
    async login(name, key, x = {}) {
      const opt = await c.call('POST', '/api/auth/login/options', { name });
      if (opt.status !== 200) return opt;
      let response;
      try { response = key.get(opt.json.options, { origin }); } catch (e) { return { status: 0, headers: {}, text: String(e), json: { error: String(e) } }; }
      if (x.tamper) response = x.tamper(response);
      const r = await c.call('POST', '/api/auth/login/verify', { ceremonyId: opt.json.ceremonyId, response });
      if (r.status === 200) c.csrf = r.json.csrf;
      return r;
    },
    /** @param {'register' | 'recovery'} purpose @param {string} token @param {string} [recoveryCode] */
    async enroll(purpose, token, recoveryCode) {
      const r = await c.call('POST', '/api/auth/enroll/start', { purpose, token, recoveryCode });
      if (r.status === 200) c.csrf = r.json.csrf;
      return r;
    },
    async logout() { const r = await c.call('POST', '/api/auth/logout', {}); c.csrf = null; return r; },
  };
  return c;
}

/**
 * A person with two registered keys, signed in with the main key. The server is `srv` (from
 * createManagerServer, listening), `repo` its repository.
 * @param {{ port: number, repo: any, origin?: string, host?: string }} s @param {{ name?: string, role?: string, projects?: string[] | null }} [p]
 */
export async function personWithKeys(s, p = {}) {
  const user = createUser(s.repo, { name: p.name ?? 'owner', role: p.role ?? 'owner', projects: p.projects ?? null }, { by: 'test' });
  const { token } = createEnrollment(s.repo, { userId: user.id, purpose: 'register', ttlMinutes: 30 }, { by: 'test' });
  const client = createClient({ port: s.port, origin: s.origin, host: s.host });
  const main = createSoftAuthenticator();
  const backup = createSoftAuthenticator();
  const e = await client.enroll('register', token);
  if (e.status !== 200) throw new Error(`enroll: ${e.status} ${e.text}`);
  const r1 = await client.register(main, 'Hauptschlüssel');
  if (r1.status !== 200) throw new Error(`register main: ${r1.status} ${r1.text}`);
  const r2 = await client.register(backup, 'Backup-Schlüssel');
  if (r2.status !== 200) throw new Error(`register backup: ${r2.status} ${r2.text}`);
  await client.logout();
  const l = await client.login(user.name, main);
  if (l.status !== 200) throw new Error(`login: ${l.status} ${l.text}`);
  client.stepUpKey = main;
  return { user, client, main, backup, recoveryCodes: /** @type {string[]} */ (r1.json.recoveryCodes) };
}
