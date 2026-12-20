// @ts-check
/**
 * The scheduler: a reconciler that moves every task one step towards its goal per tick, from
 * what is stored. Nothing important lives only in memory: after a restart the next tick
 * recovers interrupted runs (lease expired, no live job) and continues.
 *
 * Limits: at most `maxConcurrentTasks` (≤ 3) specialist runs at once, at most
 * `maxConcurrentPerProject` per project (and the project's own `maxConcurrent`), and never more
 * than a runner's capacity. Independent tasks run concurrently; dependencies wait.
 */
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { decide as decideApproval, expireApprovals, notify, requestApproval } from './approvals.mjs';
import { advanceProjectTask, approvalAction } from './project-manager.mjs';
import { classesNeedingApproval, grantedTools, taskApprovalValid } from './permissions.mjs';
import { classLabel } from './project-manager.mjs';
import { selectRunner } from './runners.mjs';
import { children, dependencyState, transition, TERMINAL } from './tasks.mjs';

/** @typedef {import('./repository.mjs').Repository} Repository */

const RATE_LIMIT_PAUSE_MS = 15 * 60e3;

/**
 * @param {{ repo: Repository, settings: any, specialists: Map<string, any>, runners: any[],
 *           consolidate: (objective: any) => Promise<void> | void, execute?: never }} o
 */
export function createScheduler(o) {
  const { repo } = o;
  /** @type {Map<string, { controller: AbortController, promise: Promise<void> }>} */
  const live = new Map();

  /**
   * Asks the user again for what is true now (project permissions, path, runners, task text).
   * Without anything left to approve the task simply goes back to the queue.
   * @param {any} t @param {any} project @param {any} spec @param {string} by @param {string} why
   */
  function askAgain(t, project, spec, by, why) {
    const tools = grantedTools(spec, project);
    const classes = classesNeedingApproval(tools, project);
    if (!classes.length) {
      transition(repo, t.id, 'queued', { by, reason: `${why}; nothing left to approve`, patch: { approval: { required: false, approvalId: null, classes: [], grantedClasses: [] }, notBefore: null } });
      return;
    }
    const a = requestApproval(repo, {
      action: approvalAction(project, t, spec, classes, tools), by: `pm:${project.id}`, ttlMs: m().approvalTtlHours * 3600e3,
      explanation: { what: `${spec.name} darf in ${project.name} ${classes.map(classLabel).join(' und ')} (${tools.join(', ')}) – erneut: ${why}`, project: project.id, systems: ['lokales Dateisystem', ...(classes.includes('execute') ? ['Befehle im Projekt (unter dem Guard): sie führen Projektcode mit deinen Benutzerrechten aus'] : [])], files: [project.location.path], cost: 'none', reversible: !classes.includes('git') && project.location.git === true, actionClass: classes.join('+') },
    });
    const approval = { required: true, approvalId: a.id, classes, grantedClasses: [] };
    if (t.status === 'waiting_for_approval') tasks().update(t.id, (x) => ({ ...x, approval }));
    else transition(repo, t.id, 'waiting_for_approval', { by, reason: `${why}; approval ${a.id} requested`, patch: { approval, notBefore: null } });
    repo.record('approval.renewed', { taskId: t.id, old: t.approval?.approvalId ?? null, new: a.id });
  }
  const m = () => o.settings.manager;
  const tasks = () => repo.collection('tasks');
  const instance = `${hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`;

  /** Approval decisions → task states. */
  function syncApprovals() {
    let changed = false;
    expireApprovals(repo);
    for (const t of tasks().list((x) => x.status === 'waiting_for_approval')) {
      const a = t.approval?.approvalId ? repo.collection('approvals').get(t.approval.approvalId) : null;
      const project = repo.collection('projects').get(t.projectId);
      const spec = o.specialists.get(t.assignedSpecialist);
      if (!a || !project || !spec) { transition(repo, t.id, 'failed', { by: 'scheduler', reason: 'approval, project or specialist missing' }); changed = true; continue; }
      if (a.status === 'approved') {
        transition(repo, t.id, 'queued', { by: 'user', reason: `approved (${a.id})`, evidence: { approvalId: a.id }, patch: { approval: { ...t.approval, grantedClasses: t.approval.classes } } });
      } else if (a.status === 'rejected' || a.status === 'cancelled') {
        transition(repo, t.id, 'cancelled', { by: 'user', reason: `${a.status} by the user${a.comment ? `: ${a.comment}` : ''}`, evidence: { approvalId: a.id } });
      } else if (a.status === 'changes_requested') {
        transition(repo, t.id, 'blocked', { by: 'user', reason: `changes requested: ${a.comment}`, evidence: { approvalId: a.id } });
      } else if (a.status === 'paused') {
        transition(repo, t.id, 'blocked', { by: 'user', reason: 'paused by the user', evidence: { approvalId: a.id } });
      } else if (a.status === 'expired') {
        transition(repo, t.id, 'blocked', { by: 'scheduler', reason: `approval ${a.id} expired; resume the task to ask again` });
      } else if (a.status === 'invalidated') {
        // Conditions changed (project permissions, path, runners): ask again for what is true now.
        askAgain(t, project, spec, `pm:${project.id}`, 'Bedingungen geändert');
      } else continue;
      changed = true;
    }
    return changed;
  }

  /** Runs whose process is gone (restart, crash) go back to the queue or fail after maxAttempts. */
  function recover() {
    let changed = false;
    const now = repo.now();
    for (const t of tasks().list((x) => x.status === 'running' && x.level === 'subtask' && !live.has(x.id))) {
      if (!leaseLost(t.lease, instance, now)) continue; // another live process on this or another machine owns it
      if (t.attempts >= m().maxAttempts) transition(repo, t.id, 'failed', { by: 'scheduler', reason: `run interrupted (no live process) after ${t.attempts} attempts` });
      else transition(repo, t.id, 'queued', { by: 'scheduler', reason: 'recovered: the run was interrupted (restart or crash); queued again' });
      changed = true;
    }
    for (const t of tasks().list((x) => x.status === 'blocked' && x.notBefore && Date.parse(x.notBefore) <= now)) {
      transition(repo, t.id, 'queued', { by: 'scheduler', reason: 'waiting time over (rate limit)', patch: { notBefore: null } });
      changed = true;
    }
    return changed;
  }

  async function advanceAggregates() {
    let changed = false;
    for (const t of tasks().list((x) => x.level === 'project' && !TERMINAL.has(x.status))) {
      if (advanceProjectTask({ repo, specialists: o.specialists, settings: o.settings }, t)) changed = true;
    }
    for (const obj of tasks().list((x) => x.level === 'objective' && !TERMINAL.has(x.status) && x.status !== 'failed' && x.status !== 'blocked')) {
      const kids = children(repo, obj.id);
      if (!kids.length) continue;
      if (obj.status === 'pending' || obj.status === 'planned') {
        transition(repo, obj.id, 'running', { by: 'central', reason: `delegated to ${kids.length} project manager(s)` });
        changed = true;
      } else if (kids.every((k) => TERMINAL.has(k.status) || k.status === 'failed')) {
        await o.consolidate(tasks().get(obj.id));
        changed = true;
      }
    }
    return changed;
  }

  function cancelBrokenDependencies() {
    let changed = false;
    for (const t of tasks().list((x) => x.level === 'subtask' && ['queued', 'pending', 'planned', 'waiting_for_approval'].includes(x.status))) {
      const d = dependencyState(repo, t);
      if (d.state === 'failed') {
        transition(repo, t.id, 'cancelled', { by: 'scheduler', reason: `dependency did not complete: ${d.ids.join(', ')}` });
        changed = true;
      }
    }
    return changed;
  }

  function startReady() {
    let changed = false;
    const running = () => tasks().list((x) => x.status === 'running' && x.level === 'subtask');
    const now = repo.now();
    const ready = tasks().list((x) => x.level === 'subtask' && x.status === 'queued' && (!x.notBefore || Date.parse(x.notBefore) <= now))
      .filter((x) => dependencyState(repo, x).state === 'ready')
      .sort((a, b) => prio(b.priority) - prio(a.priority) || String(a.createdAt).localeCompare(String(b.createdAt)));
    for (const t of ready) {
      if (live.size >= m().maxConcurrentTasks) break;
      const project = repo.collection('projects').get(t.projectId);
      if (!project || project.status !== 'active') continue;
      const perProject = Math.min(m().maxConcurrentPerProject, project.managerConfig.maxConcurrent);
      if (running().filter((x) => x.projectId === project.id).length >= perProject) continue;
      const spec = o.specialists.get(t.assignedSpecialist);
      if (!spec) { transition(repo, t.id, 'failed', { by: 'scheduler', reason: `unknown specialist ${t.assignedSpecialist}` }); changed = true; continue; }
      // An approval counts only for exactly what it was given for. Anything changed since
      // (permissions, path, runners, task text) or a revoked approval: ask again, do not run.
      if (t.approval?.required && !taskApprovalValid(repo, project, t, spec)) { askAgain(t, project, spec, 'scheduler', 'Freigabe passt nicht mehr zum Lauf'); changed = true; continue; }
      const { runner, rejected } = selectRunner(o.runners, t, project, spec);
      if (!runner) {
        const reasons = Object.entries(rejected).map(([id, r]) => `${id}: ${r.join(', ')}`).join('; ');
        if (Object.values(rejected).every((r) => r.length === 1 && r[0] === 'at capacity')) continue;
        transition(repo, t.id, 'blocked', { by: 'scheduler', reason: `no runner can run it: ${reasons || 'no runners'}` });
        changed = true;
        continue;
      }
      const controller = new AbortController();
      const lease = { runner: runner.id, owner: instance, until: new Date(repo.now() + m().leaseMinutes * 60e3).toISOString() };
      const cur = transition(repo, t.id, 'running', { by: `runner:${runner.id}`, reason: `started on ${runner.id}`, patch: { lease, runner: runner.id, attempts: t.attempts + 1 } });
      const promise = runner.start({ task: cur, project, specialist: spec, signal: controller.signal, memoryText: t.data?.memoryText })
        .then((r) => finish(cur, r), (e) => finish(cur, { execution: null, verification: { status: 'failed', checks: [{ name: 'run', ok: false, detail: String(e?.message ?? e) }] }, failure: { kind: 'unknown', message: String(e?.message ?? e) } }))
        .catch((e) => repo.record('scheduler.error', { taskId: t.id, message: String(e?.message ?? e) }))
        .finally(() => live.delete(t.id));
      live.set(t.id, { controller, promise });
      changed = true;
    }
    return changed;
  }

  /** Stores the outcome of one run; never marks unverified work as completed. @param {any} task @param {any} r */
  function finish(task, r) {
    const cur = tasks().get(task.id);
    if (!cur || cur.status !== 'running') return; // cancelled or paused meanwhile
    const exId = r.execution?.id;
    const executions = exId ? [...cur.executions, exId] : cur.executions;
    const route = r.execution ? { provider: r.execution.provider, model: r.execution.model } : cur.route;
    const result = r.execution ? { summary: r.execution.report?.summary ?? null, findings: r.verification.findings ?? [], limits: r.execution.report?.limits ?? null, changes: r.execution.report?.changes ?? [] } : null;
    const verification = { status: r.verification.status, checks: r.verification.checks.map((/** @type {any} */ c) => `${c.ok ? 'ok' : 'FAILED'} ${c.name}: ${c.detail}`), evidence: r.verification.evidence ?? [] };
    const patch = { executions, route, result, verification };
    if (r.verification.status === 'verified') {
      transition(repo, cur.id, 'completed', { by: `pm:${cur.projectId}`, reason: 'result verified', evidence: { executionId: exId }, patch });
      return;
    }
    const kind = r.failure?.kind;
    if (kind === 'rate_limit' || kind === 'unavailable') {
      transition(repo, cur.id, 'blocked', { by: 'scheduler', reason: `provider ${kind === 'rate_limit' ? 'rate limited' : 'unavailable'}; retrying later`, patch: { ...patch, notBefore: new Date(repo.now() + RATE_LIMIT_PAUSE_MS).toISOString(), attempts: Math.max(0, cur.attempts - 1) } });
      return;
    }
    if (kind === 'auth' || kind === 'permission') notify(repo, { kind: 'provider', title: `Provider-Anmeldung fehlgeschlagen (${r.failure.message.slice(0, 120)})`, projectId: cur.projectId, ref: cur.id });
    const failedChecks = r.verification.checks.filter((/** @type {any} */ c) => !c.ok).map((/** @type {any} */ c) => `${c.name}: ${c.detail}`).join('; ');
    const retryable = !['policy', 'auth', 'permission', 'cancelled'].includes(kind ?? '') && cur.attempts < m().maxAttempts;
    if (retryable) {
      transition(repo, cur.id, 'queued', { by: `pm:${cur.projectId}`, reason: `not verified, retry ${cur.attempts + 1}/${m().maxAttempts}: ${failedChecks}`.slice(0, 500), evidence: { executionId: exId }, patch: { ...patch, data: { ...cur.data, feedback: failedChecks.slice(0, 2000) } } });
    } else {
      transition(repo, cur.id, 'failed', { by: `pm:${cur.projectId}`, reason: `${kind ? `${kind}: ${r.failure.message}; ` : ''}not verified: ${failedChecks}`.slice(0, 600), evidence: { executionId: exId }, patch });
      notify(repo, { kind: 'task', title: `Aufgabe fehlgeschlagen: ${cur.title}`.slice(0, 200), projectId: cur.projectId, ref: cur.id });
    }
  }

  function heartbeat() {
    const until = new Date(repo.now() + m().leaseMinutes * 60e3).toISOString();
    for (const id of live.keys()) tasks().update(id, (t) => (t.status === 'running' ? { ...t, lease: { ...t.lease, until } } : null));
    for (const r of o.runners) r.heartbeat?.();
  }

  const api = {
    live,
    /** One reconciliation pass. @returns {Promise<boolean>} whether anything changed */
    async tick() {
      let changed = syncApprovals();
      changed = recover() || changed;
      changed = (await advanceAggregates()) || changed;
      changed = cancelBrokenDependencies() || changed;
      changed = startReady() || changed;
      heartbeat();
      return changed;
    },
    /** Ticks until nothing runs and nothing changes. @param {{ maxTicks?: number }} [opts] */
    async runUntilIdle(opts = {}) {
      for (let i = 0; i < (opts.maxTicks ?? 1000); i += 1) {
        const changed = await api.tick();
        if (live.size) { await Promise.race([...live.values()].map((j) => j.promise)); continue; }
        if (!changed) return;
      }
    },
    /** Cancels a task and everything below it. @param {string} id @param {{ by: string, reason?: string }} who */
    cancel(id, who) {
      const t = tasks().get(id);
      if (!t) throw new Error(`task ${id} not found`);
      let n = 0;
      for (const c of children(repo, id)) n += api.cancel(c.id, who);
      if (TERMINAL.has(t.status)) return n;
      live.get(id)?.controller.abort();
      transition(repo, id, 'cancelled', { by: who.by, reason: who.reason ?? 'cancelled by the user' });
      return n + 1;
    },
    /** Stops everything that has not finished. @param {{ by: string }} who */
    stopAll(who) {
      let n = 0;
      for (const t of tasks().list((x) => x.level === 'objective' && !TERMINAL.has(x.status))) n += api.cancel(t.id, { by: who.by, reason: 'stop all: requested by the user' });
      for (const t of tasks().list((x) => !TERMINAL.has(x.status))) n += api.cancel(t.id, { by: who.by, reason: 'stop all: requested by the user' });
      for (const a of repo.collection('approvals').list((x) => x.status === 'pending')) decideApproval(repo, a.id, 'cancel', { by: who.by, comment: 'stop all' });
      return n;
    },
    /** Pauses a subtask (or all subtasks below a task). @param {string} id @param {{ by: string }} who */
    pause(id, who) {
      const t = tasks().get(id);
      if (!t) throw new Error(`task ${id} not found`);
      let n = 0;
      for (const c of children(repo, id)) n += api.pause(c.id, who);
      if (TERMINAL.has(t.status) || t.status === 'blocked' || t.status === 'failed') return n;
      live.get(id)?.controller.abort();
      transition(repo, id, 'blocked', { by: who.by, reason: 'paused by the user', patch: { data: { ...t.data, pausedFrom: t.status === 'running' && t.level === 'subtask' ? 'queued' : t.status } } });
      return n + 1;
    },
    /** Resumes a paused or blocked task (and its paused children). @param {string} id @param {{ by: string }} who */
    resume(id, who) {
      const t = tasks().get(id);
      if (!t) throw new Error(`task ${id} not found`);
      let n = 0;
      if (t.status === 'blocked') {
        let to = t.data?.pausedFrom ?? (t.level === 'subtask' ? 'queued' : 'running');
        if (t.level === 'subtask' && t.approval?.required && !t.approval.grantedClasses?.length) to = 'waiting_for_approval';
        if (to === 'waiting_for_approval') {
          const project = repo.collection('projects').get(t.projectId);
          const spec = o.specialists.get(t.assignedSpecialist);
          if (!project || !spec) throw new Error('project or specialist of the task is gone');
          askAgain(t, project, spec, who.by, 'fortgesetzt');
        } else transition(repo, id, /** @type {any} */ (to), { by: who.by, reason: 'resumed by the user', patch: { notBefore: null, data: { ...t.data, pausedFrom: null } } });
        n += 1;
      }
      for (const c of children(repo, id)) n += api.resume(c.id, who);
      return n;
    },
    /** A failed subtask runs again (user's choice). @param {string} id @param {{ by: string }} who */
    retry(id, who) {
      const t = tasks().get(id);
      if (!t || t.status !== 'failed' || t.level !== 'subtask') throw new Error('only failed subtasks can be retried');
      return transition(repo, id, 'queued', { by: who.by, reason: 'retry requested by the user', patch: { attempts: 0 } });
    },
  };
  return api;
}

/**
 * Is a running task's lease lost? Expired; or owned by this scheduler instance (which has no
 * live job for it); or owned by a process on this machine that no longer exists (restart,
 * crash). A live process elsewhere keeps its tasks until its lease expires.
 * @param {any} lease @param {string} instance @param {number} now
 */
export function leaseLost(lease, instance, now) {
  if (!lease?.owner || Date.parse(lease.until) <= now) return true;
  if (lease.owner === instance) return true;
  const [host, pid] = String(lease.owner).split(':');
  if (host !== hostname()) return false;
  try { process.kill(Number(pid), 0); return false; } catch (e) { return /** @type {any} */ (e).code !== 'EPERM'; }
}

/** @param {string} p */
const prio = (p) => ({ urgent: 3, high: 2, normal: 1, low: 0 })[p] ?? 1;
