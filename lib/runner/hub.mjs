// @ts-check
/**
 * Runner hub: the manager side of the runner protocol. Runners are separate processes (the
 * sandbox runner next to the manager on the VPS, or an optional runner on the user's own
 * computer) that connect OUTBOUND to the manager and pull jobs. Nothing connects to a runner,
 * so no machine is exposed to the internet.
 *
 * Authentication is separate from the admin sign-in:
 *   1. The owner creates a one-time registration token in the Control Center (WebAuthn step-up
 *      `runner.register`, 30 minutes, single use, stored as a hash).
 *   2. The runner creates an Ed25519 key pair; the private key never leaves the runner. It sends
 *      the token and its public key once (`/runner/v1/register`).
 *   3. For work it asks for a nonce and signs it; it gets an opaque access token valid for 10
 *      minutes (memory only, stored as a hash). That token works on `/runner/v1/*` only, never on
 *      the Control Center API, and a cookie session never works on `/runner/v1/*`.
 *   4. The owner can revoke a runner at any time (step-up `runner.revoke`): its tokens die at
 *      once and its open jobs fail.
 *
 * Runners never get admin rights, provider credentials or the master key. A job carries only
 * what the runner needs (a command and the project path, or a task prompt for a local CLI).
 * What comes back (output, logs) is untrusted data.
 */
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { newId } from '../manager/repository.mjs';
import { redact } from '../providers/base.mjs';

/** @typedef {import('../manager/repository.mjs').Repository} Repository */

export const RUNNER_KINDS = /** @type {const} */ (['sandbox', 'local']);
export const JOB_KINDS = /** @type {const} */ (['exec', 'cli-agent']);
const TOKEN_TTL_MS = 10 * 60e3;
const NONCE_TTL_MS = 60e3;
const REG_TTL_MS = 30 * 60e3;
const hash = (/** @type {string} */ s) => createHash('sha256').update(s).digest('hex');
/** The bytes a runner signs. @param {string} runnerId @param {string} nonce */
export const signedText = (runnerId, nonce) => `nordbrise-runner-v1\n${runnerId}\n${nonce}`;

/**
 * @param {{ repo: Repository, now?: () => number }} o
 */
export function createRunnerHub(o) {
  const repo = o.repo;
  const now = o.now ?? Date.now;
  const col = () => repo.collection('runners');
  const jobs = () => repo.collection('runnerjobs');
  const events = new EventEmitter();
  events.setMaxListeners(1000);
  /** @type {Map<string, { runnerId: string, exp: number }>} */
  const nonces = new Map();
  /** @type {Map<string, { runnerId: string, exp: number }>} */
  const tokens = new Map();

  function sweep() {
    const t = now();
    for (const [k, v] of nonces) if (v.exp <= t) nonces.delete(k);
    for (const [k, v] of tokens) if (v.exp <= t) tokens.delete(k);
  }

  /** @param {any} r */
  const publicRunner = (r) => ({ id: r.id, name: r.name, kind: r.kind, status: r.status, projects: r.projects, registeredAt: r.registeredAt ?? null, lastSeen: r.lastSeen ?? null, createdBy: r.createdBy, revokedAt: r.revokedAt ?? null, info: r.info ?? null });

  const hub = {
    events,
    /**
     * Owner: a one-time registration token for a new runner.
     * @param {{ name: string, kind: string, projects?: string[] | null }} p @param {{ by: string }} who
     */
    issueRegistration(p, who) {
      const name = String(p.name ?? '').trim();
      if (!/^[A-Za-z0-9 ._-]{2,40}$/.test(name)) throw new Error('runner name: 2–40 letters, digits, space, . _ -');
      if (!RUNNER_KINDS.includes(/** @type {any} */ (p.kind))) throw new Error(`runner kind: ${RUNNER_KINDS.join(' or ')}`);
      const projects = p.projects == null ? null : [...new Set(p.projects.map(String))];
      if (p.kind === 'local' && !projects?.length) throw new Error('a local runner needs the projects it may work on');
      for (const id of projects ?? []) if (!repo.collection('projects').get(id)) throw new Error(`unknown project ${id}`);
      const token = randomBytes(32).toString('base64url');
      const id = newId('rn');
      col().create({ id, type: 'registered', name, kind: p.kind, projects, status: 'pending', regHash: hash(token), regExpiresAt: new Date(now() + REG_TTL_MS).toISOString(), publicKey: null, createdBy: who.by, lastSeen: null });
      repo.record('security.runner.issued', { runnerId: id, name, kind: p.kind, projects, by: who.by });
      return { runnerId: id, token, expiresAt: new Date(now() + REG_TTL_MS).toISOString() };
    },

    /** Runner: registers its public key with the one-time token. @param {{ runnerId: string, token: string, publicKey: string, info?: any }} p */
    register(p) {
      const r = col().get(String(p.runnerId ?? ''));
      const ok = r && r.type === 'registered' && r.status === 'pending' && r.regHash && Date.parse(r.regExpiresAt) > now()
        && timingSafeEqual(Buffer.from(r.regHash, 'hex'), Buffer.from(hash(String(p.token ?? '')), 'hex'));
      if (!ok) throw Object.assign(new Error('registration refused'), { status: 403 });
      let key;
      try { key = createPublicKey({ key: Buffer.from(String(p.publicKey), 'base64'), format: 'der', type: 'spki' }); } catch { key = null; }
      if (!key || key.asymmetricKeyType !== 'ed25519') throw Object.assign(new Error('an Ed25519 public key (SPKI, base64) is required'), { status: 400 });
      const info = { platform: String(p.info?.platform ?? '').slice(0, 40), version: String(p.info?.version ?? '').slice(0, 40), sandbox: String(p.info?.sandbox ?? '').slice(0, 60) };
      col().update(r.id, (x) => ({ ...x, status: 'active', regHash: null, regExpiresAt: null, publicKey: String(p.publicKey), registeredAt: repo.iso(), info }));
      repo.record('security.runner.registered', { runnerId: r.id, name: r.name, kind: r.kind, info });
      return { runnerId: r.id, kind: r.kind };
    },

    /** @param {string} runnerId */
    challenge(runnerId) {
      sweep();
      const r = col().get(String(runnerId));
      if (!r || r.status !== 'active') throw Object.assign(new Error('unknown runner'), { status: 403 });
      // At most 3 open nonces per runner (the oldest goes), so nobody can grow the map.
      const open = [...nonces].filter(([, v]) => v.runnerId === r.id);
      while (open.length >= 3) nonces.delete(/** @type {any} */ (open.shift())[0]);
      const nonce = randomBytes(32).toString('base64url');
      nonces.set(nonce, { runnerId: r.id, exp: now() + NONCE_TTL_MS });
      return { nonce };
    },

    /** Signed nonce → short-lived access token. @param {{ runnerId: string, nonce: string, signature: string }} p */
    issueToken(p) {
      sweep();
      const n = nonces.get(String(p.nonce ?? ''));
      nonces.delete(String(p.nonce ?? ''));
      const r = col().get(String(p.runnerId ?? ''));
      const fail = () => { repo.record('security.runner.auth_failed', { runnerId: String(p.runnerId ?? '').slice(0, 40) }); return Object.assign(new Error('authentication failed'), { status: 403 }); };
      if (!n || !r || n.runnerId !== r.id || r.status !== 'active' || !r.publicKey) throw fail();
      let good = false;
      try {
        const key = createPublicKey({ key: Buffer.from(r.publicKey, 'base64'), format: 'der', type: 'spki' });
        good = verify(null, Buffer.from(signedText(r.id, String(p.nonce))), key, Buffer.from(String(p.signature ?? ''), 'base64'));
      } catch { good = false; }
      if (!good) throw fail();
      const token = randomBytes(32).toString('base64url');
      tokens.set(hash(token), { runnerId: r.id, exp: now() + TOKEN_TTL_MS });
      col().update(r.id, (x) => ({ ...x, lastSeen: repo.iso() }));
      return { token, expiresInMs: TOKEN_TTL_MS };
    },

    /** The runner behind a bearer token, or null. @param {string | undefined} header */
    authenticate(header) {
      sweep();
      const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(String(header ?? ''));
      if (!m) return null;
      const t = tokens.get(hash(m[1]));
      if (!t) return null;
      const r = col().get(t.runnerId);
      if (!r || r.status !== 'active') { tokens.delete(hash(m[1])); return null; }
      return r;
    },

    /** Owner: revoke a runner; its tokens die, its open jobs fail. @param {string} id @param {{ by: string }} who */
    revoke(id, who) {
      const r = col().get(id);
      if (!r || r.type !== 'registered') throw new Error('runner not found');
      col().update(id, (x) => ({ ...x, status: 'revoked', revokedAt: repo.iso(), regHash: null }));
      for (const [k, v] of tokens) if (v.runnerId === id) tokens.delete(k);
      for (const j of jobs().list((x) => x.runnerId === id && (x.status === 'running' || x.status === 'queued'))) hub.finishInternal(j.id, { ok: false, error: 'runner revoked' });
      repo.record('security.runner.revoked', { runnerId: id, by: who.by });
      return publicRunner(col().get(id));
    },

    list() { return col().list((r) => r.type === 'registered').map(publicRunner); },
    /** Active runners of a kind (for readiness). @param {string} kind @param {string} [projectId] */
    active(kind, projectId) {
      return col().list((r) => r.type === 'registered' && r.status === 'active' && r.kind === kind && (projectId === undefined || r.projects == null || r.projects.includes(projectId)));
    },

    // --- jobs --------------------------------------------------------------------------------
    /**
     * @param {{ kind: string, runnerKind: string, projectId: string, payload: any, by: string }} p
     */
    enqueue(p) {
      if (!JOB_KINDS.includes(/** @type {any} */ (p.kind))) throw new Error('unknown job kind');
      const j = jobs().create({ id: newId('job'), kind: p.kind, runnerKind: p.runnerKind, projectId: p.projectId, payload: p.payload, status: 'queued', runnerId: null, log: [], result: null, cancelRequested: false, by: p.by, startedAt: null, finishedAt: null });
      events.emit('queued');
      return j;
    },
    /** @param {string} id */
    job(id) { return jobs().get(id); },
    /** @param {string} id @param {{ by: string }} who */
    cancel(id, who) {
      const j = jobs().get(id);
      if (!j) throw new Error('job not found');
      if (j.status === 'queued') return hub.finishInternal(id, { ok: false, error: `cancelled by ${who.by}` }, 'cancelled');
      if (j.status === 'running') return jobs().update(id, (x) => ({ ...x, cancelRequested: true }));
      return j;
    },
    /**
     * Runner: the next job it may take (long poll up to waitMs).
     * @param {any} runner @param {number} waitMs
     */
    async next(runner, waitMs) {
      const deadline = now() + Math.max(0, Math.min(waitMs, 25_000));
      const fits = (/** @type {any} */ j) => j.status === 'queued' && j.runnerKind === runner.kind && (runner.projects == null || runner.projects.includes(j.projectId));
      for (;;) {
        const j = jobs().list(fits)[0];
        if (j) {
          const taken = jobs().update(j.id, (x) => (x.status === 'queued' ? { ...x, status: 'running', runnerId: runner.id, startedAt: repo.iso() } : null));
          if (taken?.runnerId === runner.id && taken.status === 'running') {
            col().update(runner.id, (x) => ({ ...x, lastSeen: repo.iso() }));
            return { id: taken.id, kind: taken.kind, projectId: taken.projectId, payload: taken.payload };
          }
          continue;
        }
        const left = deadline - now();
        if (left <= 0) return null;
        await new Promise((resolve) => {
          const t = setTimeout(done, Math.min(left, 1000));
          function done() { clearTimeout(t); events.off('queued', done); resolve(undefined); }
          events.once('queued', done);
        });
      }
    },
    /** Runner: log lines; the answer says whether to stop. @param {any} runner @param {string} id @param {string[]} lines */
    log(runner, id, lines) {
      const j = jobs().get(id);
      if (!j || j.runnerId !== runner.id || j.status !== 'running') throw Object.assign(new Error('not your job'), { status: 403 });
      const add = (Array.isArray(lines) ? lines : []).slice(0, 200).map((l) => ({ at: repo.iso(), text: redact(String(l)).slice(0, 2000) }));
      const out = jobs().update(id, (x) => ({ ...x, log: [...x.log, ...add].slice(-2000) }));
      return { cancel: Boolean(out.cancelRequested) };
    },
    /** Runner: the result. @param {any} runner @param {string} id @param {any} result */
    finish(runner, id, result) {
      const j = jobs().get(id);
      if (!j || j.runnerId !== runner.id || j.status !== 'running') throw Object.assign(new Error('not your job'), { status: 403 });
      return hub.finishInternal(id, result);
    },
    /** @param {string} id @param {any} result @param {string} [forced] */
    finishInternal(id, result, forced) {
      const clean = {
        ok: result?.ok === true, exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : null,
        output: redact(String(result?.output ?? '')).slice(-60_000), summary: redact(String(result?.summary ?? '')).slice(0, 20_000),
        pushed: result?.pushed === true, error: result?.error ? redact(String(result.error)).slice(0, 500) : null,
      };
      const out = jobs().update(id, (x) => ({ ...x, status: forced ?? (x.cancelRequested ? 'cancelled' : clean.ok ? 'completed' : 'failed'), result: clean, finishedAt: repo.iso() }));
      events.emit(`done:${id}`);
      return out;
    },
    /**
     * Waits for a job to end. @param {string} id @param {{ timeoutMs: number, signal?: AbortSignal }} w
     * @returns {Promise<any>}
     */
    wait(id, w) {
      return new Promise((resolve) => {
        const end = () => { clearTimeout(timer); events.off(`done:${id}`, end); w.signal?.removeEventListener('abort', abort); resolve(jobs().get(id)); };
        const abort = () => { hub.cancel(id, { by: 'abort' }); };
        const timer = setTimeout(() => { hub.cancel(id, { by: 'timeout' }); const j = jobs().get(id); if (j.status === 'running') hub.finishInternal(id, { ok: false, error: 'timed out waiting for the runner' }, 'failed'); end(); }, w.timeoutMs);
        events.on(`done:${id}`, end);
        w.signal?.addEventListener('abort', abort, { once: true });
        const j = jobs().get(id);
        if (j && !['queued', 'running'].includes(j.status)) end();
      });
    },

    /**
     * The `exec` hook for Phase 1 toolboxes: runs one command in the sandbox runner.
     * @param {any} project
     * @returns {(a: { command: string, timeoutMs: number, signal?: AbortSignal }) => Promise<{ ok: boolean, output: string }>}
     */
    execFor(project) {
      return async (a) => {
        if (!hub.active('sandbox').length) return { ok: false, output: 'no sandbox runner is connected; commands are not run on the server without a sandbox' };
        const j = hub.enqueue({ kind: 'exec', runnerKind: 'sandbox', projectId: project.id, payload: { path: project.location.path, command: a.command, timeoutMs: a.timeoutMs }, by: 'specialist' });
        const done = await hub.wait(j.id, { timeoutMs: a.timeoutMs + 60_000, signal: a.signal });
        const r = done?.result;
        if (!r) return { ok: false, output: `sandbox job ${done?.status ?? 'lost'}` };
        return { ok: r.ok, output: r.error && !r.output ? `sandbox: ${r.error}` : `exit ${r.exitCode ?? '?'}\n${r.output}` };
      };
    },
  };
  return hub;
}

/** @typedef {ReturnType<typeof createRunnerHub>} RunnerHub */
