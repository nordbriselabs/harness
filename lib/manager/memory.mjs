// @ts-check
/**
 * Three memory levels, persistent, structured and searchable:
 *
 * - global:    user preferences, overall goals, cross-project decisions, principles, strategy
 * - project:   architecture, decisions, goals, known issues, constraints, open tasks, discoveries
 * - execution: plans, agent outputs, tool calls, verification results, errors of one task
 *
 * Access is checked per principal. A project manager reads global memory and its own project,
 * never another project's memory unless the user granted it (a grant with an expiry). Secrets
 * are refused, not stored redacted: memory must not hold credentials at all.
 */
import { redact } from '../providers/base.mjs';
import { newId } from './repository.mjs';

export const SCOPES = /** @type {const} */ (['global', 'project', 'execution']);
export const KINDS = {
  global: ['preference', 'goal', 'decision', 'principle', 'strategy', 'note'],
  project: ['architecture', 'decision', 'goal', 'issue', 'constraint', 'task', 'discovery', 'note'],
  execution: ['plan', 'output', 'tool', 'verification', 'error', 'note'],
};

/** @typedef {import('./repository.mjs').Repository} Repository */
/** @typedef {{ role: 'user' } | { role: 'central' } | { role: 'project-manager', projectId: string } | { role: 'specialist', projectId: string, taskId: string }} Principal */

/** A long token that looks random (key, password) rather than a word. @param {string} t */
function looksLikeSecret(t) {
  if (redact(t) !== t) return true;
  // Random-looking runs without separators: letters and digits mixed, mixed case or very long.
  // Conservative on purpose (a full 40-character commit hash is refused too; use the short one).
  for (const run of t.match(/[A-Za-z0-9]{20,}/g) ?? []) {
    const digit = /\d/.test(run);
    const letter = /[a-z]/i.test(run);
    const mixedCase = /[a-z]/.test(run) && /[A-Z]/.test(run);
    if (digit && letter && (mixedCase || run.length >= 32)) return true;
  }
  return /\b(password|passwort|passphrase|api[ _-]?key|secret)\s*[:=]\s*\S+/i.test(t);
}

/** @param {string} t */
const words = (t) => (t.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);

/** @param {Repository} repo @param {Principal} p @param {string | null} projectId */
export function canRead(repo, p, projectId) {
  if (p.role === 'user' || p.role === 'central') return true;
  if (projectId === null) return true; // global memory is shared context for every manager
  if (projectId === p.projectId) return true;
  if (p.role !== 'project-manager') return false;
  const now = repo.now();
  return repo.collection('grants').list((g) => g.from === p.projectId && g.to === projectId && !g.revokedAt && Date.parse(g.expiresAt) > now).length > 0;
}

/** @param {Principal} p @param {string} scope @param {string | null} projectId */
function canWrite(p, scope, projectId) {
  if (p.role === 'user' || p.role === 'central') return true;
  if (scope === 'global') return false; // project managers report; only the user and the central manager set global memory
  return projectId === p.projectId;
}

/**
 * @param {Repository} repo @param {Principal} principal
 * @param {{ scope: 'global' | 'project' | 'execution', projectId?: string | null, taskId?: string | null, kind: string, text: string, tags?: string[], source?: 'user' | 'agent' | 'manager', confidence?: 'confirmed' | 'unconfirmed' }} e
 */
export function remember(repo, principal, e) {
  if (!SCOPES.includes(e.scope)) throw new Error(`scope must be ${SCOPES.join(', ')}`);
  if (!KINDS[e.scope].includes(e.kind)) throw new Error(`kind for ${e.scope} memory must be ${KINDS[e.scope].join(', ')}`);
  const projectId = e.scope === 'global' ? null : e.projectId ?? null;
  if (e.scope !== 'global' && !projectId) throw new Error(`${e.scope} memory needs a projectId`);
  if (projectId && !repo.collection('projects').get(projectId)) throw new Error(`project ${projectId} is not registered`);
  if (!canWrite(principal, e.scope, projectId)) throw new Error(`${principal.role} may not write ${e.scope} memory${projectId ? ` of ${projectId}` : ''}`);
  const text = String(e.text ?? '').trim();
  if (!text || text.length > 4000) throw new Error('memory text must be 1..4000 characters');
  if (looksLikeSecret(text)) throw new Error('refused: this looks like a secret (key, token or password); memory never stores credentials');
  const tags = (e.tags ?? []).map((t) => String(t).toLowerCase().slice(0, 40)).slice(0, 10);
  const source = principal.role === 'user' ? 'user' : e.source ?? (principal.role === 'central' ? 'manager' : 'agent');
  const id = newId('m');
  repo.record('memory.added', { memoryId: id, scope: e.scope, projectId, kind: e.kind, source, by: principal.role });
  return repo.collection('memory').create({
    id, scope: e.scope, projectId, taskId: e.taskId ?? null, kind: e.kind, text, tags, source,
    confidence: source === 'user' ? 'confirmed' : e.confidence ?? 'unconfirmed', status: 'active', supersedes: null, supersededBy: null,
  });
}

/**
 * Explicit user correction: the old entry is superseded (kept for history), the new one is
 * confirmed and wins in every search.
 * @param {Repository} repo @param {string} id @param {string} text
 */
export function correct(repo, id, text) {
  const col = repo.collection('memory');
  const old = col.get(id);
  if (!old || old.status !== 'active') throw new Error(`memory ${id} is not active`);
  const next = remember(repo, { role: 'user' }, { scope: old.scope, projectId: old.projectId, taskId: old.taskId, kind: old.kind, text, tags: old.tags });
  col.update(next.id, (m) => ({ ...m, supersedes: id }));
  col.update(id, (m) => ({ ...m, status: 'superseded', supersededBy: next.id }));
  repo.record('memory.corrected', { memoryId: id, by: 'user', replacement: next.id });
  return col.get(next.id);
}

/** The user removes an entry: its text is deleted, a tombstone stays. @param {Repository} repo @param {string} id */
export function forget(repo, id) {
  const col = repo.collection('memory');
  if (!col.get(id)) throw new Error(`memory ${id} not found`);
  repo.record('memory.forgotten', { memoryId: id, by: 'user' });
  return col.update(id, (m) => ({ ...m, status: 'deleted', text: '', tags: [] }));
}

/**
 * Searchable memory: word overlap with the query, tags, user-confirmed entries first, newer
 * entries before older ones. Only entries the principal may read.
 * @param {Repository} repo @param {Principal} principal @param {string} query
 * @param {{ scope?: string, projectId?: string, kind?: string, limit?: number, includeExecution?: boolean }} [o]
 */
export function search(repo, principal, query, o = {}) {
  const q = new Set(words(query ?? ''));
  const now = repo.now();
  const hits = repo.collection('memory').list((m) => m.status === 'active'
    && (!o.scope || m.scope === o.scope) && (!o.kind || m.kind === o.kind)
    && (!o.projectId || m.projectId === o.projectId || (m.scope === 'global' && !o.scope))
    && (o.includeExecution || o.scope === 'execution' || m.scope !== 'execution')
    && canRead(repo, principal, m.projectId));
  const scored = hits.map((m) => {
    const w = words(`${m.text} ${m.tags.join(' ')} ${m.kind}`);
    let score = q.size ? w.filter((x) => q.has(x)).length / Math.sqrt(w.length + 1) : 0.01;
    if (m.tags.some((/** @type {string} */ t) => q.has(t))) score += 0.5;
    if (q.size && score === 0) return null;
    if (m.source === 'user') score *= 1.5;
    const ageDays = (now - Date.parse(m.updatedAt)) / 86400e3;
    score *= 1 / (1 + Math.max(0, ageDays) / 90);
    return { ...m, score: Math.round(score * 1000) / 1000 };
  }).filter((x) => x !== null);
  return scored.sort((a, b) => /** @type {any} */ (b).score - /** @type {any} */ (a).score).slice(0, o.limit ?? 20);
}

/**
 * Cross-project read access for one project manager, granted by the user only, with an expiry.
 * @param {Repository} repo @param {{ from: string, to: string, hours?: number, reason: string }} g
 */
export function grantCrossProject(repo, g) {
  if (g.from === g.to) throw new Error('a project always reads its own memory');
  for (const p of [g.from, g.to]) if (!repo.collection('projects').get(p)) throw new Error(`project ${p} is not registered`);
  const hours = g.hours ?? 24;
  if (!(hours > 0 && hours <= 24 * 30)) throw new Error('a grant lasts 1 hour to 30 days');
  const id = newId('g');
  repo.record('grant.created', { grantId: id, from: g.from, to: g.to, hours, by: 'user', reason: g.reason });
  return repo.collection('grants').create({ id, from: g.from, to: g.to, scope: 'read-project-memory', reason: g.reason, expiresAt: new Date(repo.now() + hours * 3600e3).toISOString(), revokedAt: null, grantedBy: 'user' });
}

/** @param {Repository} repo @param {string} id */
export function revokeGrant(repo, id) {
  repo.record('grant.revoked', { grantId: id, by: 'user' });
  return repo.collection('grants').update(id, (g) => ({ ...g, revokedAt: repo.iso() }));
}
