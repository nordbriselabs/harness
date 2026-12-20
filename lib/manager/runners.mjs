// @ts-check
/**
 * Runner abstraction: where a specialist execution runs. Phase 2 has the local runner (this
 * machine, in-process generic runtime, project sandbox). The interface is what Phase 3 remote
 * runners implement; a remote runner can be described and registered, but it never executes
 * anything in Phase 2 (no remote execution system, nothing exposed to the network).
 *
 *   Runner = {
 *     id, type: 'local' | 'remote',
 *     describe(): { id, type, capabilities, projects, providers, health, capacity: { max, inUse }, auth, lastHeartbeat },
 *     canRun(task, project, specialist): { ok, reasons },
 *     start(job): Promise<result>,   // job = { task, project, specialist, signal, ... }
 *     heartbeat(): void,
 *   }
 */
import { existsSync } from 'node:fs';
import { providerAccounts } from './accounts.mjs';
import { openStore } from '../store.mjs';

/** @typedef {import('./repository.mjs').Repository} Repository */

/**
 * @param {{ repo: Repository, id?: string, maxConcurrent: number, centralAi: () => any, env: Record<string, string | undefined>,
 *           execute: (job: any) => Promise<any> }} o
 */
export function createLocalRunner(o) {
  const id = o.id ?? 'local';
  let inUse = 0;
  const capabilities = ['generic-runtime', 'local-files', 'read', 'execute', 'modify', 'git'];
  const providers = () => providerAccounts(o.centralAi(), { env: o.env, health: openStore(o.repo.dir).health() })
    .map((p) => ({ name: p.name, usable: p.usable, auth: p.auth, rateLimitedUntil: p.rateLimitedUntil }));
  const runner = {
    id,
    type: /** @type {const} */ ('local'),
    describe() {
      const projects = o.repo.collection('projects').list((p) => p.status !== 'removed' && (p.runners ?? []).includes(id)).map((p) => p.id);
      const pv = providers();
      const last = o.repo.collection('runners').get(id)?.lastHeartbeat ?? null;
      return {
        id, type: 'local', capabilities, projects, providers: pv,
        health: pv.some((p) => p.usable) ? 'ok' : 'no-usable-provider',
        capacity: { max: o.maxConcurrent, inUse },
        auth: 'local process of the signed-in user (no network listener)',
        lastHeartbeat: last,
      };
    },
    /** @param {any} task @param {any} project @param {any} specialist */
    canRun(task, project, specialist) {
      /** @type {string[]} */
      const reasons = [];
      if (!(project.runners ?? []).includes(id)) reasons.push(`project ${project.id} is not assigned to runner ${id}`);
      if (project.location?.type !== 'local') reasons.push('the project has no local working directory (remote targets need a Phase 3 runner)');
      else if (!existsSync(project.location.path)) reasons.push(`working directory ${project.location.path} is missing`);
      for (const a of specialist?.access ?? []) if (!capabilities.includes(a)) reasons.push(`runner cannot ${a}`);
      if (!providers().some((p) => p.usable)) reasons.push('no usable provider on this runner');
      return { ok: reasons.length === 0, reasons };
    },
    hasCapacity() { return inUse < o.maxConcurrent; },
    /** @param {any} job */
    async start(job) {
      if (inUse >= o.maxConcurrent) throw new Error(`runner ${id} is at capacity`);
      inUse += 1;
      runner.heartbeat();
      try { return await o.execute({ ...job, runnerId: id }); } finally { inUse -= 1; runner.heartbeat(); }
    },
    heartbeat() {
      const col = o.repo.collection('runners');
      const rec = { type: 'local', lastHeartbeat: o.repo.iso(), capacity: { max: o.maxConcurrent, inUse } };
      if (col.get(id)) col.update(id, (r) => ({ ...r, ...rec })); else col.create({ id, ...rec });
    },
  };
  return runner;
}

/**
 * A remote runner as it will exist in Phase 3: describable and selectable by capability, but in
 * Phase 2 it refuses every job (no remote execution, no exposed machines).
 * @param {{ id: string, target: string, capabilities?: string[] }} o
 */
export function createRemoteRunner(o) {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(o.id)) throw new Error('runner id: lowercase letters, digits, -');
  return {
    id: o.id,
    type: /** @type {const} */ ('remote'),
    describe() {
      return { id: o.id, type: 'remote', capabilities: o.capabilities ?? [], projects: [], providers: [], health: 'not-available-in-phase-2', capacity: { max: 0, inUse: 0 }, auth: 'not configured (Phase 3: mutually authenticated, outbound-only connection)', lastHeartbeat: null, target: o.target };
    },
    canRun() { return { ok: false, reasons: ['remote runners execute nothing before Phase 3'] }; },
    hasCapacity() { return false; },
    async start() { throw new Error('remote runners execute nothing before Phase 3'); },
    heartbeat() {},
  };
}

/**
 * The first runner that can run this task now, with the reasons of the others.
 * @param {any[]} runners @param {any} task @param {any} project @param {any} specialist
 */
export function selectRunner(runners, task, project, specialist) {
  /** @type {Record<string, string[]>} */
  const rejected = {};
  for (const r of runners) {
    const c = r.canRun(task, project, specialist);
    if (!c.ok) { rejected[r.id] = c.reasons; continue; }
    if (!r.hasCapacity()) { rejected[r.id] = ['at capacity']; continue; }
    return { runner: r, rejected };
  }
  return { runner: null, rejected };
}
