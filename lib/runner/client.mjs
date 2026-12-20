// @ts-check
/**
 * Runner side of the runner protocol (see hub.mjs). The runner connects outbound only; it holds
 * an Ed25519 private key (state directory, 0600) and fetches 10-minute access tokens by signing
 * a nonce. It never holds an admin session, a provider key or the manager's master key.
 *
 * Job handlers:
 *   exec       (sandbox runner) one command in bubblewrap: only the project directory, no network
 *   cli-agent  (local runner)   Claude CLI or Codex CLI on the user's own computer, in a git
 *              worktree of a repository the user allowed explicitly (`allow-repo`), pushing only
 *              to the task branch (cli-agent.mjs)
 */
import { generateKeyPairSync, createPrivateKey, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { signedText } from './hub.mjs';
import { runSandboxed } from './sandbox.mjs';
import { runCliAgent } from './cli-agent.mjs';

/** https, or http on this machine only. @param {string} u */
export function checkManagerUrl(u) {
  let url;
  try { url = new URL(String(u)); } catch { throw new Error('--url must be a URL'); }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new Error('the manager URL must be https (http only for localhost)');
  if (url.pathname !== '/' || url.search || url.username || url.password) throw new Error('the manager URL is an origin without path or credentials');
  return url.origin;
}

/** @param {string} dir */
export function loadState(dir) {
  const file = path.join(dir, 'runner.json');
  if (!existsSync(file)) throw new Error(`no runner registered in ${dir} (node bin/runner.mjs register …)`);
  const st = JSON.parse(readFileSync(file, 'utf8'));
  return { ...st, privateKeyPem: readFileSync(path.join(dir, 'runner-key.pem'), 'utf8'), dir };
}

/** @param {string} dir @param {any} st */
export function saveState(dir, st) {
  const { privateKeyPem, dir: _d, ...rest } = st;
  writeFileSync(path.join(dir, 'runner.json.tmp'), `${JSON.stringify(rest, null, 2)}\n`, { mode: 0o600 });
  renameSync(path.join(dir, 'runner.json.tmp'), path.join(dir, 'runner.json'));
}

/**
 * Registers this runner with the one-time token from the Control Center.
 * @param {{ url: string, runnerId: string, token: string, dir: string, fetch?: typeof fetch, info?: any }} o
 */
export async function registerRunner(o) {
  const origin = checkManagerUrl(o.url);
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  chmodSync(o.dir, 0o700);
  if (existsSync(path.join(o.dir, 'runner-key.pem'))) throw new Error(`${o.dir} already holds a runner; use another --state directory`);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const f = o.fetch ?? fetch;
  const res = await f(`${origin}/runner/v1/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runnerId: o.runnerId, token: o.token, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), info: o.info ?? {} }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`registration failed: ${res.status} ${data.error ?? ''}`);
  writeFileSync(path.join(o.dir, 'runner-key.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  saveState(o.dir, { url: origin, runnerId: data.runnerId, kind: data.kind, repos: {}, projectsRoot: null, toolchains: [] });
  return { runnerId: data.runnerId, kind: data.kind };
}

/**
 * @param {{ url: string, runnerId: string, privateKeyPem: string }} st @param {{ fetch?: typeof fetch, now?: () => number }} [x]
 */
export function createRunnerClient(st, x = {}) {
  const f = x.fetch ?? fetch;
  const now = x.now ?? Date.now;
  const origin = checkManagerUrl(st.url);
  const key = createPrivateKey(st.privateKeyPem);
  /** @type {{ token: string, exp: number } | null} */
  let cur = null;

  /** @param {string} p @param {any} body @param {string | null} [auth] */
  async function post(p, body, auth = null) {
    const res = await f(`${origin}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(40_000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`${p}: ${res.status} ${data.error ?? ''}`), { status: res.status });
    return data;
  }

  const c = {
    async token() {
      if (cur && cur.exp - now() > 60_000) return cur.token;
      const { nonce } = await post('/runner/v1/challenge', { runnerId: st.runnerId });
      const signature = sign(null, Buffer.from(signedText(st.runnerId, nonce)), key).toString('base64');
      const t = await post('/runner/v1/token', { runnerId: st.runnerId, nonce, signature });
      cur = { token: t.token, exp: now() + t.expiresInMs };
      return cur.token;
    },
    /** @param {string} p @param {any} body */
    async authed(p, body) {
      try { return await post(p, body, await c.token()); } catch (e) {
        if (/** @type {any} */ (e).status === 401) { cur = null; return post(p, body, await c.token()); }
        throw e;
      }
    },
    /** @param {number} waitMs */
    next: async (waitMs) => (await c.authed('/runner/v1/jobs/next', { waitMs })).job,
    /** @param {string} id @param {string[]} lines @returns {Promise<{ cancel: boolean }>} */
    log: (id, lines) => c.authed(`/runner/v1/jobs/${encodeURIComponent(id)}/log`, { lines }),
    /** @param {string} id @param {any} r */
    result: (id, r) => c.authed(`/runner/v1/jobs/${encodeURIComponent(id)}/result`, r),
  };
  return c;
}

/**
 * Runs one job and reports it. Log lines go up in batches; a cancel answer aborts the job.
 * @param {ReturnType<typeof createRunnerClient>} client @param {any} st runner state @param {any} job
 */
export async function handleJob(client, st, job) {
  const ac = new AbortController();
  /** @type {string[]} */
  let buf = [];
  const flush = async () => {
    const lines = buf; buf = [];
    try { const r = await client.log(job.id, lines); if (r.cancel) ac.abort(); } catch { /* keep working; the result reports */ }
  };
  const timer = setInterval(() => { flush(); }, 2000);
  /** @type {any} */
  let result;
  try {
    if (job.kind === 'exec' && st.kind === 'sandbox') {
      const dir = insideRoot(st.projectsRoot, job.payload?.path);
      result = await runSandboxed({ projectDir: dir, command: String(job.payload.command), timeoutMs: Number(job.payload.timeoutMs) || 300_000, signal: ac.signal, toolchains: st.toolchains ?? [], onLine: (l) => buf.push(l) });
    } else if (job.kind === 'cli-agent' && st.kind === 'local') {
      result = await runCliAgent({ payload: job.payload, repos: st.repos ?? {}, cli: st.cli ?? {}, signal: ac.signal, onLine: (l) => buf.push(l) });
    } else {
      result = { ok: false, error: `this ${st.kind} runner does not take ${job.kind} jobs` };
    }
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearInterval(timer);
  }
  await flush();
  await client.result(job.id, result);
  return result;
}

/** A project path from a job, accepted only inside the configured root. @param {string | null} root @param {unknown} p */
export function insideRoot(root, p) {
  if (!root) throw new Error('this sandbox runner has no --projects-root; it runs nothing');
  const r = realpathSync(root);
  const abs = realpathSync(String(p ?? ''));
  if (abs === r || !abs.startsWith(`${r}${path.sep}`)) throw new Error('the project directory is outside the runner\'s projects root');
  return abs;
}
