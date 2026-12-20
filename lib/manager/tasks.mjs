// @ts-check
/**
 * Unified, hierarchical task system of the Central AI Manager:
 *
 *   objective (global, owned by the central manager)
 *     → project task (owned by the project manager of one project)
 *       → subtask (one specialist agent; its runs are execution records)
 *
 * Every status change goes through `transition`, which checks the state machine, writes an
 * execution record (event) and links it in the task history. A task can only become
 * `completed` with a passed verification that names its evidence: the manager never reports
 * work as done that nobody checked.
 */
import { newId } from './repository.mjs';

export const STATUSES = /** @type {const} */ ([
  'pending', 'planned', 'waiting_for_approval', 'queued', 'running', 'blocked', 'failed', 'completed', 'cancelled',
]);
export const TERMINAL = new Set(['completed', 'cancelled']);
export const LEVELS = /** @type {const} */ (['objective', 'project', 'subtask']);
export const PRIORITIES = /** @type {const} */ (['low', 'normal', 'high', 'urgent']);

/** Allowed transitions. `failed → queued` is a retry, `running → queued` a recovery. */
export const TRANSITIONS = /** @type {Record<string, string[]>} */ ({
  pending: ['planned', 'waiting_for_approval', 'queued', 'running', 'blocked', 'failed', 'cancelled'],
  planned: ['waiting_for_approval', 'queued', 'running', 'blocked', 'failed', 'cancelled'],
  waiting_for_approval: ['queued', 'planned', 'blocked', 'failed', 'cancelled'],
  queued: ['running', 'waiting_for_approval', 'blocked', 'failed', 'cancelled'],
  running: ['completed', 'failed', 'blocked', 'queued', 'cancelled', 'waiting_for_approval'],
  blocked: ['queued', 'planned', 'waiting_for_approval', 'running', 'failed', 'cancelled'],
  failed: ['queued', 'cancelled'],
  completed: [],
  cancelled: [],
});

/** @typedef {import('./repository.mjs').Repository} Repository */

/**
 * Finds a dependency cycle (list of ids) in a graph id → deps, or null.
 * @param {Map<string, string[]>} graph
 */
export function findCycle(graph) {
  /** @type {Map<string, number>} */
  const state = new Map(); // 1 visiting, 2 done
  /** @type {string[]} */
  const stack = [];
  /** @param {string} id @returns {string[] | null} */
  const visit = (id) => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const d of graph.get(id) ?? []) { const c = visit(d); if (c) return c; }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const id of graph.keys()) { const c = visit(id); if (c) return c; }
  return null;
}

/** @param {Repository} repo */
function graphOf(repo) {
  return new Map(repo.collection('tasks').list().map((t) => [t.id, t.dependencies ?? []]));
}

/**
 * Creates a task. Checks parent, project, dependencies and cycles before anything is written.
 * @param {Repository} repo
 * @param {{ level: 'objective' | 'project' | 'subtask', title: string, description?: string, parentId?: string | null, projectId?: string | null,
 *           priority?: string, assignedManager?: string, assignedSpecialist?: string | null, dependencies?: string[], kind?: string,
 *           approval?: any, data?: any, status?: 'pending' | 'planned' }} input
 * @param {{ by: string, reason?: string }} actor
 */
export function createTask(repo, input, actor) {
  if (!LEVELS.includes(input.level)) throw new Error(`level must be ${LEVELS.join(', ')}`);
  if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('a task needs a title');
  const priority = input.priority ?? 'normal';
  if (!PRIORITIES.includes(/** @type {any} */ (priority))) throw new Error(`priority must be ${PRIORITIES.join(', ')}`);
  const tasks = repo.collection('tasks');
  const parent = input.parentId ? tasks.get(input.parentId) : null;
  if (input.parentId && !parent) throw new Error(`parent ${input.parentId} not found`);
  if (input.level === 'objective' && parent) throw new Error('an objective has no parent');
  if (input.level === 'project' && parent && parent.level !== 'objective') throw new Error('a project task belongs to an objective');
  if (input.level === 'subtask' && (!parent || parent.level !== 'project')) throw new Error('a subtask belongs to a project task');
  if (input.level !== 'objective') {
    if (!input.projectId) throw new Error('project and subtasks need a projectId');
    const p = repo.collection('projects').get(input.projectId);
    if (!p || p.status === 'removed') throw new Error(`project ${input.projectId} is not registered`);
    if (parent && parent.projectId && parent.projectId !== input.projectId) throw new Error('a subtask stays in the project of its parent');
  }
  const deps = [...new Set(input.dependencies ?? [])];
  for (const d of deps) if (!tasks.get(d)) throw new Error(`dependency ${d} not found`);
  const id = newId('t');
  const graph = graphOf(repo);
  graph.set(id, deps);
  const cycle = findCycle(graph);
  if (cycle) throw new Error(`dependency cycle: ${cycle.join(' → ')}`);
  const status = input.status ?? 'pending';
  const ev = repo.record('task.created', { taskId: id, level: input.level, projectId: input.projectId ?? null, by: actor.by, reason: actor.reason ?? null });
  return tasks.create({
    id, level: input.level, kind: input.kind ?? null, title: input.title.trim().slice(0, 300), description: (input.description ?? '').slice(0, 8000),
    parentId: parent?.id ?? null, objectiveId: input.level === 'objective' ? id : (parent?.objectiveId ?? null),
    projectId: input.projectId ?? null, status, priority,
    assignedManager: input.assignedManager ?? (input.level === 'objective' ? 'central' : `pm:${input.projectId}`),
    assignedSpecialist: input.assignedSpecialist ?? null,
    route: null, runner: null,
    dependencies: deps,
    history: [{ at: repo.iso(), from: null, to: status, by: actor.by, reason: actor.reason ?? 'created', recordId: ev.id }],
    executions: [], result: null,
    verification: { status: 'pending', checks: [], evidence: [] },
    approval: input.approval ?? { required: false, approvalId: null, classes: [] },
    attempts: 0, lease: null, blockedReason: null, notBefore: null, data: input.data ?? {},
  });
}

/**
 * Changes the status. The record says who and why and, where it matters, the evidence.
 * @param {Repository} repo @param {string} id @param {string} to
 * @param {{ by: string, reason: string, evidence?: Record<string, any>, patch?: Record<string, any> }} record
 */
export function transition(repo, id, to, record) {
  if (!STATUSES.includes(/** @type {any} */ (to))) throw new Error(`unknown status ${to}`);
  if (!record?.by || !record?.reason) throw new Error('a status change needs an execution record (by, reason)');
  const tasks = repo.collection('tasks');
  const cur = tasks.get(id);
  if (!cur) throw new Error(`task ${id} not found`);
  if (!TRANSITIONS[cur.status].includes(to)) throw new Error(`task ${id}: ${cur.status} → ${to} is not allowed`);
  const next = { ...cur, ...(record.patch ?? {}) };
  if (to === 'completed') {
    const v = next.verification;
    if (v?.status !== 'verified' || !Array.isArray(v.evidence) || v.evidence.length === 0) {
      throw new Error(`task ${id} cannot complete: its result is not verified (${v?.status ?? 'no verification'})`);
    }
  }
  const ev = repo.record('task.transition', { taskId: id, projectId: cur.projectId, from: cur.status, to, by: record.by, reason: record.reason, evidence: record.evidence ?? null });
  return tasks.update(id, (t) => ({
    ...t, ...(record.patch ?? {}), status: to,
    blockedReason: to === 'blocked' ? record.reason : null,
    lease: to === 'running' ? (record.patch?.lease ?? t.lease) : null,
    history: [...t.history, { at: repo.iso(), from: cur.status, to, by: record.by, reason: record.reason, recordId: ev.id }].slice(-200),
  }));
}

/**
 * Adds a dependency after creation, refusing cycles.
 * @param {Repository} repo @param {string} id @param {string} dep @param {{ by: string }} actor
 */
export function addDependency(repo, id, dep, actor) {
  const tasks = repo.collection('tasks');
  if (!tasks.get(id) || !tasks.get(dep)) throw new Error('both tasks must exist');
  const graph = graphOf(repo);
  graph.set(id, [...new Set([...(graph.get(id) ?? []), dep])]);
  const cycle = findCycle(graph);
  if (cycle) throw new Error(`dependency cycle: ${cycle.join(' → ')}`);
  repo.record('task.dependency', { taskId: id, dependsOn: dep, by: actor.by });
  return tasks.update(id, (t) => ({ ...t, dependencies: [...new Set([...t.dependencies, dep])] }));
}

/** Dependency state of a task: ready (all completed), waiting, or failed (a dependency can no longer complete). @param {Repository} repo @param {any} task */
export function dependencyState(repo, task) {
  const tasks = repo.collection('tasks');
  const deps = (task.dependencies ?? []).map((d) => tasks.get(d));
  const broken = deps.filter((d) => !d || d.status === 'cancelled' || d.status === 'failed');
  if (broken.length) return { state: 'failed', ids: broken.map((d) => d?.id ?? '?') };
  if (deps.every((d) => d.status === 'completed')) return { state: 'ready', ids: [] };
  return { state: 'waiting', ids: deps.filter((d) => d.status !== 'completed').map((d) => d.id) };
}

/** @param {Repository} repo @param {string} id */
export function children(repo, id) {
  return repo.collection('tasks').list((t) => t.parentId === id);
}

/**
 * One view of all tasks across projects: objectives with their project tasks and subtasks,
 * counts per status and per project.
 * @param {Repository} repo @param {{ projectId?: string }} [filter]
 */
export function unifiedView(repo, filter = {}) {
  const all = repo.collection('tasks').list((t) => !filter.projectId || t.projectId === filter.projectId || t.level === 'objective');
  const slim = (/** @type {any} */ t) => ({
    id: t.id, level: t.level, kind: t.kind, title: t.title, status: t.status, priority: t.priority, projectId: t.projectId,
    assignedManager: t.assignedManager, assignedSpecialist: t.assignedSpecialist, route: t.route, runner: t.runner,
    dependencies: t.dependencies, verification: t.verification?.status, blockedReason: t.blockedReason,
    approval: t.approval?.approvalId ?? null, updatedAt: t.updatedAt, createdAt: t.createdAt, attempts: t.attempts,
  });
  const byParent = new Map();
  for (const t of all) { const k = t.parentId ?? ''; if (!byParent.has(k)) byParent.set(k, []); byParent.get(k).push(t); }
  /** @param {any} t @returns {any} */
  const tree = (t) => ({ ...slim(t), children: (byParent.get(t.id) ?? []).map(tree) });
  const objectives = (byParent.get('') ?? []).filter((t) => t.level === 'objective')
    .filter((o) => !filter.projectId || (byParent.get(o.id) ?? []).some((c) => c.projectId === filter.projectId));
  /** @type {Record<string, number>} */
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  /** @type {Record<string, Record<string, number>>} */
  const perProject = {};
  for (const t of all) {
    counts[t.status] += 1;
    if (t.projectId) { perProject[t.projectId] ??= {}; perProject[t.projectId][t.status] = (perProject[t.projectId][t.status] ?? 0) + 1; }
  }
  return { objectives: objectives.map(tree).reverse(), counts, perProject, total: all.length };
}
