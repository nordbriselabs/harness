// @ts-check
/**
 * Central project registry. A project is a working directory on this machine (Git or not) or,
 * from Phase 3 on, a remote execution target. Registration never grants more than reading:
 * every other action class must be granted explicitly and is recorded with who granted it.
 * The manager can explain, per project, what it may do there and why.
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { invalidateForProject, notify } from './approvals.mjs';
import { transition, TERMINAL } from './tasks.mjs';

export const ACTION_CLASSES = /** @type {const} */ (['read', 'execute', 'modify', 'git', 'network', 'destructive', 'billable']);
/** What each class may be set to. Network stays denied in Phase 2 (hard limit 2); destructive never runs without approval. */
export const CLASS_MODES = /** @type {Record<string, string[]>} */ ({
  read: ['allow', 'deny'],
  // Running commands executes project code with the user's rights: always per-run approval.
  execute: ['deny', 'approve'],
  modify: ['deny', 'approve', 'allow'],
  git: ['deny', 'approve'],
  network: ['deny'],
  destructive: ['deny', 'approve'],
  billable: ['deny', 'approve'],
});
export const DEFAULT_PERMISSIONS = Object.freeze({ read: 'allow', execute: 'deny', modify: 'deny', git: 'deny', network: 'deny', destructive: 'deny', billable: 'deny' });
export const STATUS = /** @type {const} */ (['active', 'paused', 'removed']);

/** @typedef {import('./repository.mjs').Repository} Repository */

/** @param {string} name */
export function slugify(name) {
  return String(name).toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 40) || 'project';
}

/** @param {string} a @param {string} b */
const within = (a, b) => a === b || a.startsWith(`${b}${path.sep}`);

/**
 * Validates and normalizes a local working directory.
 * @param {Repository} repo @param {string} p @param {{ env: Record<string, string | undefined>, centralDir: string, except?: string, projectsRoot?: string | null, serverMode?: boolean }} o
 */
export function checkWorkingDir(repo, p, o) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('the working directory must be an absolute path');
  if (!existsSync(p) || !statSync(p).isDirectory()) throw new Error(`${p} is not a directory`);
  const real = realpathSync(p);
  const home = realpathSync(o.env.HOME || homedir());
  if (real === path.parse(real).root) throw new Error('the file system root cannot be a project');
  if (real === home) throw new Error('your home directory cannot be a project (it holds credentials and every other project)');
  if (within(real, path.join(home, '.ssh')) || within(real, path.join(home, '.config')) || /(^|\/)\.nordbrise-harness(\/|$)/.test(real)) {
    throw new Error('configuration and credential directories cannot be projects');
  }
  for (const sys of ['/proc', '/sys', '/dev', '/run', '/etc', '/boot']) if (within(real, sys)) throw new Error(`system directories (${sys}) cannot be projects`);
  // Server mode: only inside the configured projects root, never anywhere else on the server.
  const rootSetting = o.projectsRoot ?? o.env.NORDBRISE_PROJECTS_ROOT ?? null;
  const serverMode = o.serverMode ?? Boolean(o.env.NORDBRISE_PUBLIC_ORIGIN);
  if (serverMode && !rootSetting) throw new Error('server mode needs a projects root (NORDBRISE_PROJECTS_ROOT or manager.projectsRoot); projects can only live there');
  if (rootSetting) {
    if (!existsSync(rootSetting)) throw new Error(`the projects root ${rootSetting} does not exist`);
    const root = realpathSync(rootSetting);
    if (real === root || !within(real, root)) throw new Error(`projects must be inside the projects root ${root}`);
  }
  const central = existsSync(o.centralDir) ? realpathSync(o.centralDir) : o.centralDir;
  if (within(central, real) || within(real, central)) throw new Error('a project cannot contain the manager\'s own state');
  for (const other of repo.collection('projects').list((x) => x.status !== 'removed' && x.id !== o.except && x.location.type === 'local')) {
    const op = other.location.path;
    if (within(real, op) || within(op, real)) throw new Error(`${real} overlaps project ${other.id} (${op}); projects must not contain each other`);
  }
  return real;
}

/** @param {any} perms */
function checkPermissions(perms) {
  const out = { ...DEFAULT_PERMISSIONS };
  for (const [k, v] of Object.entries(perms ?? {})) {
    if (!CLASS_MODES[k]) throw new Error(`unknown action class ${k} (known: ${ACTION_CLASSES.join(', ')})`);
    if (!CLASS_MODES[k].includes(/** @type {string} */ (v))) throw new Error(`${k} can be ${CLASS_MODES[k].join(' or ')}${k === 'network' ? ' (hard limit 2: no network traffic in Phase 2)' : ''}`);
    /** @type {any} */ (out)[k] = v;
  }
  return out;
}

/** @param {any} cfg */
function checkManagerConfig(cfg) {
  const out = { maxConcurrent: 1, specialists: null, checks: /** @type {{ name: string, command: string }[]} */ ([]), ...(cfg ?? {}) };
  for (const k of Object.keys(out)) if (!['maxConcurrent', 'specialists', 'checks'].includes(k)) throw new Error(`managerConfig: unknown key ${k}`);
  if (!Number.isInteger(out.maxConcurrent) || out.maxConcurrent < 1 || out.maxConcurrent > 3) throw new Error('managerConfig.maxConcurrent must be 1..3');
  if (out.specialists !== null && (!Array.isArray(out.specialists) || out.specialists.some((s) => !/^[a-z][a-z-]{0,40}$/.test(s)))) throw new Error('managerConfig.specialists must be null (all) or a list of specialist names');
  if (!Array.isArray(out.checks) || out.checks.length > 10 || out.checks.some((c) => !c || typeof c.name !== 'string' || typeof c.command !== 'string' || !c.command.trim() || c.command.length > 300)) {
    throw new Error('managerConfig.checks must be a list of {name, command} (at most 10)');
  }
  return out;
}

/** @param {string | undefined} u */
function checkRepoUrl(u) {
  if (u === undefined || u === null || u === '') return null;
  if (!/^(https:\/\/[^\s@/]+\/[^\s]+|git@[\w.-]+:[\w./-]+|ssh:\/\/[^\s]+)$/.test(u) || /\/\/[^/]*:[^/]*@/.test(u)) throw new Error('repoUrl must be an https, ssh or git@ URL without credentials');
  return u;
}

/**
 * @param {Repository} repo
 * @param {{ name: string, id?: string, description?: string, path?: string, remoteTarget?: string, repoUrl?: string, defaultBranch?: string,
 *           instructions?: string, permissions?: Record<string, string>, managerConfig?: any, runners?: string[] }} input
 * @param {{ by: string, env: Record<string, string | undefined>, centralDir: string, projectsRoot?: string | null, serverMode?: boolean }} o
 */
export function registerProject(repo, input, o) {
  if (typeof input.name !== 'string' || !input.name.trim()) throw new Error('a project needs a name');
  const id = input.id ?? slugify(input.name);
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(id)) throw new Error('project id: lowercase letters, digits and -, starting with a letter');
  const existing = repo.collection('projects').get(id);
  if (existing && existing.status !== 'removed') throw new Error(`project ${id} already exists`);
  if (existing) repo.collection('projects').remove(id);
  if (Boolean(input.path) === Boolean(input.remoteTarget)) throw new Error('give either a local path or a remote target');
  /** @type {any} */
  let location;
  if (input.path) {
    const real = checkWorkingDir(repo, input.path, o);
    location = { type: 'local', path: real, git: existsSync(path.join(real, '.git')) };
  } else {
    if (!/^[a-z][a-z0-9+.-]*:\/\/[^\s]+$/i.test(String(input.remoteTarget))) throw new Error('remoteTarget must be a URL-like target (runner://name/path)');
    location = { type: 'remote', target: input.remoteTarget, git: null };
  }
  const permissions = checkPermissions(input.permissions);
  const granted = Object.entries(permissions).filter(([k, v]) => /** @type {any} */ (DEFAULT_PERMISSIONS)[k] !== v).map(([k, v]) => ({ class: k, mode: v, by: o.by, at: repo.iso() }));
  repo.record('project.registered', { projectId: id, location: location.type, by: o.by, granted });
  return repo.collection('projects').create({
    id, name: input.name.trim().slice(0, 80), description: (input.description ?? '').slice(0, 1000),
    location, repoUrl: checkRepoUrl(input.repoUrl), defaultBranch: input.defaultBranch ?? (location.git ? 'main' : null),
    instructions: (input.instructions ?? '').slice(0, 4000),
    managerConfig: checkManagerConfig(input.managerConfig),
    permissions, grants: granted,
    runners: input.runners ?? (location.type === 'local' ? ['local'] : []),
    memoryLocation: `memory (scope project, projectId ${id})`,
    status: 'active', lastActivity: repo.iso(), registeredBy: o.by,
  });
}

/**
 * Edits a project. Changing the location or permissions invalidates its open approvals: the user
 * approved actions under the old conditions.
 * @param {Repository} repo @param {string} id @param {Record<string, any>} patch
 * @param {{ by: string, env: Record<string, string | undefined>, centralDir: string, projectsRoot?: string | null, serverMode?: boolean }} o
 */
export function editProject(repo, id, patch, o) {
  const col = repo.collection('projects');
  const cur = col.get(id);
  if (!cur || cur.status === 'removed') throw new Error(`project ${id} is not registered`);
  const allowed = ['name', 'description', 'path', 'repoUrl', 'defaultBranch', 'instructions', 'permissions', 'managerConfig', 'runners'];
  for (const k of Object.keys(patch)) if (!allowed.includes(k)) throw new Error(`${k} cannot be edited`);
  const next = { ...cur };
  let material = false;
  if (patch.name !== undefined) next.name = String(patch.name).trim().slice(0, 80);
  if (patch.description !== undefined) next.description = String(patch.description).slice(0, 1000);
  if (patch.instructions !== undefined) next.instructions = String(patch.instructions).slice(0, 4000);
  if (patch.defaultBranch !== undefined) next.defaultBranch = patch.defaultBranch;
  if (patch.repoUrl !== undefined) next.repoUrl = checkRepoUrl(patch.repoUrl);
  if (patch.managerConfig !== undefined) next.managerConfig = checkManagerConfig({ ...cur.managerConfig, ...patch.managerConfig });
  if (patch.runners !== undefined) { next.runners = patch.runners; material = true; }
  if (patch.path !== undefined) {
    const real = checkWorkingDir(repo, patch.path, { ...o, except: id });
    next.location = { type: 'local', path: real, git: existsSync(path.join(real, '.git')) };
    material = true;
  }
  if (patch.permissions !== undefined) {
    next.permissions = checkPermissions({ ...cur.permissions, ...patch.permissions });
    const changes = Object.entries(next.permissions).filter(([k, v]) => cur.permissions[k] !== v).map(([k, v]) => ({ class: k, mode: v, by: o.by, at: repo.iso() }));
    next.grants = [...(cur.grants ?? []), ...changes].slice(-50);
    if (changes.length) material = true;
  }
  repo.record('project.edited', { projectId: id, fields: Object.keys(patch), by: o.by, material });
  if (material) invalidateForProject(repo, id, 'project location, permissions or runners changed');
  return col.update(id, () => next);
}

/** @param {Repository} repo @param {string} id @param {'paused' | 'active'} status @param {{ by: string }} o */
export function setProjectStatus(repo, id, status, o) {
  const col = repo.collection('projects');
  const cur = col.get(id);
  if (!cur || cur.status === 'removed') throw new Error(`project ${id} is not registered`);
  repo.record(status === 'paused' ? 'project.paused' : 'project.resumed', { projectId: id, by: o.by });
  return col.update(id, (p) => ({ ...p, status }));
}

/**
 * Removes a project from the registry: open tasks are cancelled (with records), its approvals
 * invalidated. Memory and history stay (purge is a separate, explicit step) and nothing in the
 * project directory is touched.
 * @param {Repository} repo @param {string} id @param {{ by: string }} o
 */
export function removeProject(repo, id, o) {
  const col = repo.collection('projects');
  const cur = col.get(id);
  if (!cur || cur.status === 'removed') throw new Error(`project ${id} is not registered`);
  for (const t of repo.collection('tasks').list((x) => x.projectId === id && !TERMINAL.has(x.status))) {
    transition(repo, t.id, 'cancelled', { by: o.by, reason: `project ${id} removed from the registry` });
  }
  invalidateForProject(repo, id, 'project removed');
  repo.record('project.removed', { projectId: id, by: o.by });
  notify(repo, { kind: 'project', title: `Projekt ${cur.name} aus der Registry entfernt`, projectId: id });
  return col.update(id, (p) => ({ ...p, status: 'removed' }));
}

/** @param {Repository} repo @param {string} id */
export function touch(repo, id) {
  repo.collection('projects').update(id, (p) => ({ ...p, lastActivity: repo.iso() }));
}

/** @param {Repository} repo @param {{ includeRemoved?: boolean }} [o] */
export function listProjects(repo, o = {}) {
  return repo.collection('projects').list((p) => o.includeRemoved || p.status !== 'removed');
}

/**
 * Which projects the manager can access, what it may do there and why.
 * @param {Repository} repo
 */
export function explainAccess(repo) {
  return listProjects(repo, { includeRemoved: false }).map((p) => {
    const can = Object.entries(p.permissions).filter(([, v]) => v === 'allow').map(([k]) => k);
    const ask = Object.entries(p.permissions).filter(([, v]) => v === 'approve').map(([k]) => k);
    const never = Object.entries(p.permissions).filter(([, v]) => v === 'deny').map(([k]) => k);
    /** @type {string[]} */
    const why = [`registered by ${p.registeredBy} at ${p.createdAt}`];
    for (const g of p.grants ?? []) why.push(`${g.class} set to ${g.mode} by ${g.by} at ${g.at}`);
    if (p.location.type === 'local') why.push(`file access only inside ${p.location.path} (sandbox: realpath, no symlinks out, secrets unreadable)`);
    else why.push(`remote target ${p.location.target}: no runner for it until Phase 3`);
    if (p.status === 'paused') why.push('paused: no new work starts');
    return { id: p.id, name: p.name, status: p.status, location: p.location, runners: p.runners, allowed: can, needsApproval: ask, denied: never, why };
  });
}
