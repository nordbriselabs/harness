// @ts-check
/**
 * The central approval inbox. Every approval belongs to one concrete action and its parameters
 * (hashed). It expires, it is invalidated when the action changes materially (different hash),
 * and it can be consumed once. An approval never overrides a hard limit: a billable action is
 * refused while the policy forbids billed usage, whatever the inbox says.
 */
import { hashOf, newId } from './repository.mjs';

export const DECISIONS = /** @type {const} */ (['approve', 'reject', 'request_changes', 'pause', 'cancel']);
export const DEFAULT_TTL_MS = 24 * 3600e3;

/** @typedef {import('./repository.mjs').Repository} Repository */
/**
 * @typedef {{ kind: string, projectId: string | null, taskId: string | null, params: Record<string, any> }} Action
 * @typedef {{ what: string, project: string | null, systems: string[], files: string[], cost: 'none' | 'possible', reversible: boolean, actionClass: string }} Explanation
 */

/**
 * Opens a request (or returns the open one for the same action).
 * @param {Repository} repo @param {{ action: Action, explanation: Explanation, ttlMs?: number, by: string, singleUse?: boolean }} req
 */
export function requestApproval(repo, req) {
  if (!req.action?.kind) throw new Error('an approval needs an action');
  const e = req.explanation;
  if (!e || typeof e.what !== 'string' || typeof e.reversible !== 'boolean' || !['none', 'possible'].includes(e.cost)) {
    throw new Error('an approval needs an explanation: what, project, systems, files, cost, reversible');
  }
  const paramsHash = hashOf(req.action);
  const col = repo.collection('approvals');
  expireApprovals(repo);
  const open = col.list((a) => a.paramsHash === paramsHash && (a.status === 'pending' || (a.status === 'approved' && !a.consumedAt)));
  if (open.length) return open[0];
  const id = newId('ap');
  repo.record('approval.requested', { approvalId: id, kind: req.action.kind, projectId: req.action.projectId, taskId: req.action.taskId, actionClass: e.actionClass, by: req.by });
  const rec = col.create({
    id, status: 'pending', action: req.action, paramsHash, explanation: { systems: [], files: [], project: null, ...e },
    singleUse: req.singleUse ?? false,
    expiresAt: new Date(repo.now() + (req.ttlMs ?? DEFAULT_TTL_MS)).toISOString(), requestedBy: req.by,
    decidedAt: null, decidedBy: null, decision: null, comment: null, consumedAt: null,
  });
  notify(repo, { kind: 'approval', title: `Freigabe nötig: ${e.what}`.slice(0, 200), projectId: req.action.projectId, ref: id });
  return rec;
}

/** Marks pending or unused approved requests past their time as expired. @param {Repository} repo */
export function expireApprovals(repo) {
  const col = repo.collection('approvals');
  const now = repo.now();
  for (const a of col.list((x) => (x.status === 'pending' || (x.status === 'approved' && !x.consumedAt)) && Date.parse(x.expiresAt) <= now)) {
    col.update(a.id, (x) => ({ ...x, status: 'expired' }));
    repo.record('approval.expired', { approvalId: a.id, taskId: a.action.taskId });
  }
}

/**
 * The user's decision. `policyAllows(action)` is asked for approvals: an action the policy
 * forbids (billed usage while billing is off) cannot be approved.
 * @param {Repository} repo @param {string} id @param {string} decision
 * @param {{ by: string, comment?: string, policyAllows?: (a: any) => { allowed: boolean, reasons: string[] } }} o
 */
export function decide(repo, id, decision, o) {
  if (!DECISIONS.includes(/** @type {any} */ (decision))) throw new Error(`decision must be ${DECISIONS.join(', ')}`);
  if (decision === 'request_changes' && !o.comment) throw new Error('say which changes you want (comment)');
  expireApprovals(repo);
  const col = repo.collection('approvals');
  const a = col.get(id);
  if (!a) throw new Error(`approval ${id} not found`);
  if (a.status !== 'pending') throw new Error(`approval ${id} is ${a.status}; only pending requests can be decided`);
  if (decision === 'approve' && o.policyAllows) {
    const p = o.policyAllows(a);
    if (!p.allowed) throw new Error(`cannot be approved: ${p.reasons.join('; ')}`);
  }
  const status = { approve: 'approved', reject: 'rejected', request_changes: 'changes_requested', pause: 'paused', cancel: 'cancelled' }[decision];
  repo.record('approval.decided', { approvalId: id, decision, by: o.by, taskId: a.action.taskId, comment: o.comment ?? null });
  return col.update(id, (x) => ({ ...x, status, decision, decidedAt: repo.iso(), decidedBy: o.by, comment: o.comment ?? null }));
}

/**
 * Is exactly this action approved (same hash, not expired, not consumed)?
 * @param {Repository} repo @param {Action} action
 */
export function isApproved(repo, action) {
  expireApprovals(repo);
  const h = hashOf(action);
  return repo.collection('approvals').list((a) => a.paramsHash === h && a.status === 'approved' && !a.consumedAt)[0] ?? null;
}

/** Uses a single-use approval up. @param {Repository} repo @param {string} id */
export function consume(repo, id) {
  repo.record('approval.consumed', { approvalId: id });
  return repo.collection('approvals').update(id, (a) => (a.status === 'approved' && !a.consumedAt ? { ...a, consumedAt: repo.iso() } : null));
}

/**
 * The action of a task changed: every open or unused approval of that task with another hash is
 * invalidated (the user approved something else).
 * @param {Repository} repo @param {string} taskId @param {Action | null} current @param {string} reason
 */
export function invalidateForTask(repo, taskId, current, reason) {
  const h = current ? hashOf(current) : null;
  const col = repo.collection('approvals');
  const hit = col.list((a) => a.action.taskId === taskId && a.paramsHash !== h && (a.status === 'pending' || (a.status === 'approved' && !a.consumedAt)));
  for (const a of hit) {
    col.update(a.id, (x) => ({ ...x, status: 'invalidated', comment: reason }));
    repo.record('approval.invalidated', { approvalId: a.id, taskId, reason });
  }
  return hit.length;
}

/** Invalidates open approvals of a project (its permissions or location changed). @param {Repository} repo @param {string} projectId @param {string} reason */
export function invalidateForProject(repo, projectId, reason) {
  const col = repo.collection('approvals');
  const hit = col.list((a) => a.action.projectId === projectId && (a.status === 'pending' || (a.status === 'approved' && !a.consumedAt)));
  for (const a of hit) {
    col.update(a.id, (x) => ({ ...x, status: 'invalidated', comment: reason }));
    repo.record('approval.invalidated', { approvalId: a.id, projectId, reason });
  }
  return hit.length;
}

/** @param {Repository} repo @param {{ status?: string }} [f] */
export function inbox(repo, f = {}) {
  expireApprovals(repo);
  return repo.collection('approvals').list((a) => !f.status || a.status === f.status).reverse();
}

/**
 * Local notifications (never pushed anywhere: hard limit 2, no network traffic).
 * @param {Repository} repo @param {{ kind: string, title: string, projectId?: string | null, ref?: string | null, body?: string }} n
 */
export function notify(repo, n) {
  return repo.collection('notifications').create({ id: newId('n'), kind: n.kind, title: n.title, body: n.body ?? '', projectId: n.projectId ?? null, ref: n.ref ?? null, read: false });
}
