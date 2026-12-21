// @ts-check
/**
 * Persistence of the Central AI Manager: local-first, no database server, no dependency.
 *
 * Layout under the central directory (default `~/.nordbrise-harness/central`, 0700):
 *   <collection>/<id>.json   one record per file, written atomically (temp file + rename)
 *   events.jsonl             append-only execution records and audit (redacted, via lib/store.mjs)
 *
 * Every record carries `id`, `version`, `createdAt` and `updatedAt`. `update` runs under a lock
 * (an exclusive lock directory, safe between the CLI and the server process) and bumps the
 * version, so a later server database can map each collection to a table with optimistic
 * locking without changing callers: they only use the Repository interface below.
 *
 * Every string written is redacted (lib/providers/base.mjs redact): a credential that reaches a
 * task description or an agent report never lands on disk.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { redact } from '../providers/base.mjs';
import { openStore } from '../store.mjs';

export const COLLECTIONS = /** @type {const} */ ([
  'projects', 'tasks', 'approvals', 'memory', 'grants', 'conversations', 'executions', 'runners', 'notifications', 'pm',
  'users', 'credentials', 'enrollments', 'secrets', 'locks', 'cloudtasks', 'runnerjobs',
]);

/**
 * The central directory. Outside every repository; the guard already blocks agents from
 * `~/.nordbrise-harness` (hooks/guard.mjs aiStores).
 * @param {Record<string, string | undefined>} [env]
 */
export function centralDir(env = process.env) {
  if (env.NORDBRISE_MANAGER_DIR) return path.resolve(env.NORDBRISE_MANAGER_DIR);
  return path.join(env.HOME || homedir(), '.nordbrise-harness', 'central');
}

/** Short random id with a readable prefix. @param {string} prefix */
export function newId(prefix) {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

/** JSON with sorted keys: equal values give equal text (for hashes). @param {unknown} v @returns {string} */
export function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(/** @type {any} */ (v)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/** @param {unknown} v */
export function hashOf(v) {
  return createHash('sha256').update(stableJson(v)).digest('hex');
}

/** Deep redaction of every string. @param {any} v @returns {any} */
export function scrub(v) {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]));
  return v;
}

const ID = /^[a-z][a-z0-9_-]{0,63}$/;

/** Blocking sleep for the short lock wait (the repository is synchronous by design). @param {number} ms */
function pause(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/**
 * @param {string} dir
 * @param {{ now?: () => number }} [opts]
 */
export function openRepository(dir, opts = {}) {
  const now = opts.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const events = openStore(dir);

  /** Runs fn while holding the lock of a collection. @template T @param {string} name @param {() => T} fn @returns {T} */
  function withLock(name, fn) {
    const lock = path.join(dir, `${name}.lock`);
    const deadline = Date.now() + 5000;
    for (;;) {
      try { mkdirSync(lock); break; } catch (e) {
        if (/** @type {any} */ (e).code !== 'EEXIST') throw e;
        // A lock left behind by a crashed process: older than 30 s is stale.
        try { if (Date.now() - statSync(lock).mtimeMs > 30_000) { rmdirSync(lock); continue; } } catch { continue; }
        if (Date.now() > deadline) throw new Error(`${name} is locked by another process`);
        pause(10);
      }
    }
    try { return fn(); } finally { try { rmdirSync(lock); } catch { /* already gone */ } }
  }

  /** @param {string} name */
  function collection(name) {
    if (!COLLECTIONS.includes(/** @type {any} */ (name))) throw new Error(`unknown collection ${name}`);
    const cdir = path.join(dir, name);
    const file = (/** @type {string} */ id) => {
      if (typeof id !== 'string' || !ID.test(id)) throw new Error(`invalid id ${String(id).slice(0, 40)}`);
      return path.join(cdir, `${id}.json`);
    };
    const read = (/** @type {string} */ f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
    const write = (/** @type {any} */ rec) => {
      mkdirSync(cdir, { recursive: true, mode: 0o700 });
      const f = file(rec.id);
      const tmp = `${f}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, f);
    };
    return {
      name,
      /** @param {string} id @returns {any | null} */
      get(id) { const f = file(id); return existsSync(f) ? read(f) : null; },
      /** @param {(r: any) => boolean} [filter] @returns {any[]} */
      list(filter) {
        if (!existsSync(cdir)) return [];
        const out = [];
        for (const n of readdirSync(cdir)) {
          if (!n.endsWith('.json')) continue;
          const r = read(path.join(cdir, n));
          if (r && (!filter || filter(r))) out.push(r);
        }
        return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
      },
      /** Creates a record; fails if the id exists. @param {any} rec */
      create(rec) {
        return withLock(name, () => {
          if (existsSync(file(rec.id))) throw new Error(`${name}/${rec.id} already exists`);
          const t = iso();
          const out = scrub({ ...rec, version: 1, createdAt: t, updatedAt: t });
          write(out);
          return out;
        });
      },
      /**
       * Read-modify-write under the lock. fn gets a copy and returns the new record (or null to
       * leave it unchanged). With `expectedVersion`, a concurrent change is a conflict.
       * @param {string} id @param {(r: any) => any} fn @param {{ expectedVersion?: number }} [o]
       */
      update(id, fn, o = {}) {
        return withLock(name, () => {
          const cur = read(file(id));
          if (!cur) throw new Error(`${name}/${id} not found`);
          if (o.expectedVersion !== undefined && cur.version !== o.expectedVersion) throw new Error(`${name}/${id} changed concurrently (version ${cur.version}, expected ${o.expectedVersion})`);
          const next = fn(JSON.parse(JSON.stringify(cur)));
          if (next === null || next === undefined) return cur;
          const out = scrub({ ...next, id: cur.id, version: cur.version + 1, createdAt: cur.createdAt, updatedAt: iso() });
          write(out);
          return out;
        });
      },
      /** @param {string} id */
      remove(id) { return withLock(name, () => { rmSync(file(id), { force: true }); }); },
    };
  }

  /** @type {Map<string, ReturnType<typeof collection>>} */
  const cache = new Map();
  return {
    dir,
    now,
    iso,
    /** @param {string} name */
    collection(name) {
      if (!cache.has(name)) cache.set(name, collection(name));
      return /** @type {ReturnType<typeof collection>} */ (cache.get(name));
    },
    /**
     * Appends an execution record / audit event (redacted). Returns the record with its id.
     * @param {string} type @param {Record<string, any>} data
     */
    record(type, data) {
      const rec = { id: newId('ev'), type, ...data };
      events.append('audit', rec);
      return rec;
    },
    /** @param {{ since?: number, type?: string | RegExp, limit?: number, filter?: (r: any) => boolean }} [o] */
    events(o = {}) {
      let list = events.read('audit', { since: o.since });
      if (o.type) list = list.filter((r) => (typeof o.type === 'string' ? r.type === o.type : /** @type {RegExp} */ (o.type).test(r.type)));
      if (o.filter) list = list.filter(o.filter);
      return o.limit ? list.slice(-o.limit) : list;
    },
  };
}

/** @typedef {ReturnType<typeof openRepository>} Repository */
