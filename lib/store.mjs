// @ts-check
/**
 * Local state of the AI layer: run records, tool audit, benchmark results, provider health.
 * Plain JSONL files in a state directory outside the repository. Nothing is ever sent anywhere
 * (no telemetry); every record is redacted before it is written, and records hold numbers,
 * names and short redacted summaries only, never file contents or prompts.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { redact } from './providers/base.mjs';

const MAX_BYTES = 5 * 1024 * 1024;

/**
 * `HARNESS_STATE_DIR`, else `~/.nordbrise-harness/<project folder name>`. In cloud runs the
 * directory lives as long as the container; long-term figures come from GitHub (bin/metrics.mjs).
 * @param {string} projectDir @param {Record<string, string | undefined>} [env]
 */
export function stateDir(projectDir, env = process.env) {
  if (env.HARNESS_STATE_DIR) return path.resolve(env.HARNESS_STATE_DIR);
  const slug = path.basename(path.resolve(projectDir)).replace(/[^\w.-]/g, '_') || 'project';
  return path.join(env.HOME || homedir(), '.nordbrise-harness', slug);
}

/** Deep-redacts strings of a record. @param {any} v @returns {any} */
function scrub(v) {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]));
  return v;
}

/** @param {string} dir */
export function openStore(dir) {
  const file = (/** @type {string} */ name) => path.join(dir, `${name}.jsonl`);
  return {
    dir,
    /** @param {'runs' | 'audit' | 'bench'} name @param {object} record */
    append(name, record) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const f = file(name);
      if (existsSync(f) && statSync(f).size > MAX_BYTES) renameSync(f, `${f}.1`);
      appendFileSync(f, `${JSON.stringify(scrub({ ts: new Date().toISOString(), ...record }))}\n`, { mode: 0o600 });
    },
    /** @param {'runs' | 'audit' | 'bench'} name @param {{ since?: number }} [opts] @returns {any[]} */
    read(name, opts = {}) {
      const out = [];
      for (const f of [`${file(name)}.1`, file(name)]) {
        if (!existsSync(f)) continue;
        for (const line of readFileSync(f, 'utf8').split('\n')) {
          if (!line) continue;
          try {
            const r = JSON.parse(line);
            if (!opts.since || Date.parse(r.ts) >= opts.since) out.push(r);
          } catch { /* a torn last line after a crash: skip */ }
        }
      }
      return out;
    },
    health() {
      const f = path.join(dir, 'health.json');
      try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; } catch { return {}; }
    },
    /** Records the outcome of a request to a provider (health for routing and the Control Center). @param {string} provider @param {{ ok: boolean, kind?: string, message?: string, check?: object }} r */
    recordHealth(provider, r) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const all = this.health();
      const now = new Date().toISOString();
      const prev = all[provider] ?? { consecutiveFailures: 0 };
      all[provider] = r.ok
        ? { ...prev, state: 'up', lastOkAt: now, consecutiveFailures: 0, ...(r.check ? { lastCheck: scrub(r.check) } : {}) }
        : { ...prev, state: 'down', lastFailureAt: now, consecutiveFailures: (prev.consecutiveFailures ?? 0) + 1, lastError: { kind: r.kind, message: redact(r.message ?? '').slice(0, 200) }, ...(r.check ? { lastCheck: scrub(r.check) } : {}) };
      const f = path.join(dir, 'health.json');
      writeFileSync(`${f}.tmp`, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
      renameSync(`${f}.tmp`, f);
    },
  };
}
