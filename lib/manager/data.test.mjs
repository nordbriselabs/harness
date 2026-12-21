import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { world, makeProject } from '../testing/manager-fixtures.mjs';
import { openRepository, hashOf } from './repository.mjs';
import { createTask, transition, addDependency, dependencyState, unifiedView, findCycle } from './tasks.mjs';
import { requestApproval, decide, isApproved, consume, invalidateForTask, inbox } from './approvals.mjs';
import { remember, search, correct, forget, grantCrossProject, revokeGrant } from './memory.mjs';
import { checkWorkingDir, registerProject, editProject, setProjectStatus, removeProject, explainAccess } from './registry.mjs';
import { effectiveConfig, loadSettings, projectAiConfig, saveSettings } from './settings.mjs';
import { DEFAULT_CONFIG, mergeConfig } from '../config.mjs';

const reg = (w, name, extra = {}) => {
  const dir = makeProject(w, name, { 'README.md': `# ${name}\n` });
  return registerProject(w.repo, { name, path: dir, ...extra }, { by: 'user', env: w.env, centralDir: w.central });
};

test('repository: atomic records, versions, private files, redaction and conflicts', () => {
  const w = world();
  const col = w.repo.collection('tasks');
  const r = col.create({ id: 't_1', title: 'token sk-ant-abcdefghijklmnopqrstuvwxyz0123' });
  assert.equal(r.version, 1);
  assert.match(r.title, /\[redacted\]/, 'secrets never reach disk');
  const f = path.join(w.central, 'tasks', 't_1.json');
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(statSync(w.central).mode & 0o777, 0o700);
  assert.doesNotMatch(readFileSync(f, 'utf8'), /sk-ant-/);
  const u = col.update('t_1', (x) => ({ ...x, title: 'b' }));
  assert.equal(u.version, 2);
  assert.throws(() => col.update('t_1', (x) => x, { expectedVersion: 1 }), /changed concurrently/);
  assert.throws(() => col.create({ id: 't_1' }), /already exists/);
  assert.throws(() => col.get('../etc/passwd'), /invalid id/);
  assert.throws(() => w.repo.collection('nope'), /unknown collection/);
  // A second process (a second repository on the same dir) sees the same state.
  assert.equal(openRepository(w.central).collection('tasks').get('t_1').title, 'b');
  const ev = w.repo.record('x', { note: 'Bearer abcdefghijklmnop1234' });
  assert.equal(w.repo.events({ type: 'x' }).at(-1).id, ev.id);
  assert.doesNotMatch(JSON.stringify(w.repo.events()), /abcdefghijklmnop1234/);
  assert.equal(hashOf({ a: 1, b: [2] }), hashOf({ b: [2], a: 1 }), 'hash independent of key order');
});

test('registry: least privilege, validation, overlap, edit, pause, remove, access explanation', () => {
  const w = world();
  const a = reg(w, 'Website', { description: 'Marketing website' });
  assert.equal(a.id, 'website');
  assert.deepEqual(a.permissions, { read: 'allow', execute: 'deny', modify: 'deny', git: 'deny', network: 'deny', destructive: 'deny', billable: 'deny' });
  assert.equal(a.location.git, false, 'non-git projects are fine');
  assert.throws(() => registerProject(w.repo, { name: 'home', path: w.home }, { by: 'user', env: w.env, centralDir: w.central }), /home directory/);
  assert.throws(() => registerProject(w.repo, { name: 'root', path: '/' }, { by: 'user', env: w.env, centralDir: w.central }), /root/);
  assert.throws(() => registerProject(w.repo, { name: 'inner', path: path.join(a.location.path) }, { by: 'user', env: w.env, centralDir: w.central }), /overlaps/);
  assert.throws(() => registerProject(w.repo, { name: 'rel', path: 'relative/dir' }, { by: 'user', env: w.env, centralDir: w.central }), /absolute/);
  // System directories never; in server mode only inside the projects root.
  assert.throws(() => registerProject(w.repo, { name: 'etc', path: '/etc' }, { by: 'user', env: w.env, centralDir: w.central }), /system directories/);
  assert.throws(() => registerProject(w.repo, { name: 'proc', path: '/proc/self' }, { by: 'user', env: w.env, centralDir: w.central }), /system directories/);
  const outside = path.join(w.root, 'outside'); mkdirSync(outside);
  const rootDir = path.join(w.root, 'projects-root'); mkdirSync(path.join(rootDir, 'inside'), { recursive: true });
  const server = { by: 'user', env: { ...w.env, NORDBRISE_PUBLIC_ORIGIN: 'https://nb.example.org' }, centralDir: w.central };
  assert.throws(() => registerProject(w.repo, { name: 'srv', path: outside }, server), /needs a projects root/);
  assert.throws(() => registerProject(w.repo, { name: 'srv', path: outside }, { ...server, projectsRoot: rootDir }), /inside the projects root/);
  assert.throws(() => registerProject(w.repo, { name: 'srv', path: rootDir }, { ...server, projectsRoot: rootDir }), /inside the projects root/);
  assert.equal(checkWorkingDir(w.repo, path.join(rootDir, 'inside'), { ...server, env: { ...server.env, NORDBRISE_PROJECTS_ROOT: rootDir } }), realpathSync(path.join(rootDir, 'inside')));
  assert.throws(() => reg(w, 'net', { permissions: { network: 'allow' } }), /network can be deny/);
  assert.throws(() => reg(w, 'destr', { permissions: { destructive: 'allow' } }), /destructive can be deny or approve/);
  assert.throws(() => reg(w, 'creds', { repoUrl: 'https://user:pw@github.com/o/r' }), /without credentials/);
  // A symlink to the home directory is resolved and refused.
  const link = path.join(w.root, 'homelink');
  symlinkSync(w.home, link);
  assert.throws(() => registerProject(w.repo, { name: 'link', path: link }, { by: 'user', env: w.env, centralDir: w.central }), /home directory/);

  const b = reg(w, 'API', { permissions: { execute: 'approve', modify: 'approve' } });
  assert.deepEqual(b.grants.map((g) => `${g.class}:${g.mode}:${g.by}`).sort(), ['execute:approve:user', 'modify:approve:user']);
  const e = editProject(w.repo, 'api', { permissions: { modify: 'deny' }, description: 'Backend' }, { by: 'user', env: w.env, centralDir: w.central });
  assert.equal(e.permissions.modify, 'deny');
  assert.equal(setProjectStatus(w.repo, 'api', 'paused', { by: 'user' }).status, 'paused');
  const access = explainAccess(w.repo);
  const api = access.find((x) => x.id === 'api');
  assert.deepEqual(api.allowed.sort(), ['read']);
  assert.deepEqual(api.needsApproval.sort(), ['execute']);
  assert.ok(api.why.some((x) => /paused/.test(x)));
  assert.ok(api.why.some((x) => /modify set to deny by user/.test(x)));
  removeProject(w.repo, 'website', { by: 'user' });
  assert.equal(explainAccess(w.repo).length, 1);
  assert.ok(w.repo.events({ type: 'project.removed' }).length === 1);
});

test('tasks: hierarchy, state machine, records for every change, cycles, verified completion only', () => {
  const w = world();
  reg(w, 'alpha');
  const o = createTask(w.repo, { level: 'objective', title: 'Analyse' }, { by: 'user' });
  assert.throws(() => createTask(w.repo, { level: 'subtask', title: 'x', projectId: 'alpha', parentId: o.id }, { by: 'central' }), /belongs to a project task/);
  assert.throws(() => createTask(w.repo, { level: 'project', title: 'x', projectId: 'nope', parentId: o.id }, { by: 'central' }), /not registered/);
  const p = createTask(w.repo, { level: 'project', title: 'alpha', projectId: 'alpha', parentId: o.id }, { by: 'central' });
  assert.equal(p.assignedManager, 'pm:alpha');
  assert.equal(p.objectiveId, o.id);
  const s1 = createTask(w.repo, { level: 'subtask', title: 'arch', projectId: 'alpha', parentId: p.id, assignedSpecialist: 'architect' }, { by: 'pm:alpha' });
  const s2 = createTask(w.repo, { level: 'subtask', title: 'sec', projectId: 'alpha', parentId: p.id, dependencies: [s1.id] }, { by: 'pm:alpha' });
  assert.throws(() => addDependency(w.repo, s1.id, s2.id, { by: 'pm:alpha' }), /cycle/);
  assert.deepEqual(findCycle(new Map([['a', ['b']], ['b', ['c']], ['c', ['a']]])), ['a', 'b', 'c', 'a']);
  assert.equal(dependencyState(w.repo, w.repo.collection('tasks').get(s2.id)).state, 'waiting');

  assert.throws(() => transition(w.repo, s1.id, 'running', {}), /execution record/);
  assert.throws(() => transition(w.repo, s1.id, 'completed', { by: 'x', reason: 'y' }), /not allowed/);
  transition(w.repo, s1.id, 'queued', { by: 'pm:alpha', reason: 'planned' });
  transition(w.repo, s1.id, 'running', { by: 'runner:local', reason: 'started' });
  assert.throws(() => transition(w.repo, s1.id, 'completed', { by: 'runner:local', reason: 'done' }), /not verified/);
  const done = transition(w.repo, s1.id, 'completed', { by: 'pm:alpha', reason: 'verified', patch: { verification: { status: 'verified', checks: ['x'], evidence: ['ex_1'] } } });
  assert.equal(done.status, 'completed');
  assert.equal(done.history.length, 4);
  for (const h of done.history) assert.ok(w.repo.events().some((e) => e.id === h.recordId), 'every history entry points to an execution record');
  assert.throws(() => transition(w.repo, s1.id, 'queued', { by: 'x', reason: 'y' }), /not allowed/, 'completed is final');
  assert.equal(dependencyState(w.repo, w.repo.collection('tasks').get(s2.id)).state, 'ready');
  transition(w.repo, s2.id, 'cancelled', { by: 'user', reason: 'no longer needed' });
  const v = unifiedView(w.repo);
  assert.equal(v.objectives.length, 1);
  assert.equal(v.objectives[0].children[0].children.length, 2);
  assert.equal(v.counts.completed, 1);
  assert.equal(v.perProject.alpha.cancelled, 1);
});

test('approvals: explained, bound to parameters, expire, invalidate on change, single use, policy wins', () => {
  const w = world();
  reg(w, 'alpha');
  const action = { kind: 'specialist-run', projectId: 'alpha', taskId: 't_x', params: { classes: ['modify'], description: 'fix' } };
  const explanation = { what: 'Dateien ändern', project: 'alpha', systems: ['Dateisystem'], files: ['/x'], cost: 'none', reversible: true, actionClass: 'modify' };
  assert.throws(() => requestApproval(w.repo, { action, explanation: { what: 'x' }, by: 'pm' }), /explanation/);
  const a = requestApproval(w.repo, { action, explanation, by: 'pm:alpha', ttlMs: 3600e3 });
  assert.equal(requestApproval(w.repo, { action, explanation, by: 'pm:alpha' }).id, a.id, 'same action, same request');
  assert.equal(inbox(w.repo, { status: 'pending' }).length, 1);
  assert.equal(w.repo.collection('notifications').list().length, 1, 'the user is notified');
  assert.equal(isApproved(w.repo, action), null);
  assert.throws(() => decide(w.repo, a.id, 'request_changes', { by: 'user' }), /which changes/);
  decide(w.repo, a.id, 'approve', { by: 'user' });
  assert.equal(isApproved(w.repo, action).id, a.id);
  assert.equal(isApproved(w.repo, { ...action, params: { ...action.params, description: 'other' } }), null, 'a changed action is not approved');
  assert.equal(invalidateForTask(w.repo, 't_x', { ...action, params: { classes: ['modify', 'execute'] } }, 'scope grew'), 1);
  assert.equal(isApproved(w.repo, action), null, 'invalidated');

  const b = requestApproval(w.repo, { action: { ...action, taskId: 't_y' }, explanation, by: 'pm', ttlMs: 1000, singleUse: true });
  w.clock.advance(2000);
  assert.throws(() => decide(w.repo, b.id, 'approve', { by: 'user' }), /expired/);

  const c = requestApproval(w.repo, { action: { ...action, taskId: 't_z' }, explanation, by: 'pm', singleUse: true });
  decide(w.repo, c.id, 'approve', { by: 'user' });
  consume(w.repo, c.id);
  assert.equal(isApproved(w.repo, { ...action, taskId: 't_z' }), null, 'used up');

  const bill = requestApproval(w.repo, { action: { kind: 'billable', projectId: 'alpha', taskId: 't_b', params: { provider: 'openai' } }, explanation: { ...explanation, cost: 'possible', actionClass: 'billable' }, by: 'central' });
  assert.throws(() => decide(w.repo, bill.id, 'approve', { by: 'user', policyAllows: () => ({ allowed: false, reasons: ['hard limit 1'] }) }), /hard limit 1/);
  decide(w.repo, bill.id, 'reject', { by: 'user' });
  assert.ok(w.repo.events({ type: 'approval.decided' }).length >= 3);
});

test('memory: three levels, search, user corrections, no secrets, project isolation and grants', () => {
  const w = world();
  reg(w, 'alpha'); reg(w, 'beta');
  const user = { role: 'user' };
  const pmA = { role: 'project-manager', projectId: 'alpha' };
  const pmB = { role: 'project-manager', projectId: 'beta' };
  remember(w.repo, user, { scope: 'global', kind: 'preference', text: 'Reports in German, short and concrete' });
  const g = remember(w.repo, user, { scope: 'global', kind: 'principle', text: 'Security before speed' });
  remember(w.repo, pmA, { scope: 'project', projectId: 'alpha', kind: 'architecture', text: 'alpha uses a hexagonal architecture with SQLite' });
  remember(w.repo, pmB, { scope: 'project', projectId: 'beta', kind: 'issue', text: 'beta private: payment module flaky' });
  remember(w.repo, pmA, { scope: 'execution', projectId: 'alpha', taskId: 't_1', kind: 'output', text: 'architect report summary' });
  assert.throws(() => remember(w.repo, pmA, { scope: 'global', kind: 'principle', text: 'x' }), /may not write global/);
  assert.throws(() => remember(w.repo, pmA, { scope: 'project', projectId: 'beta', kind: 'note', text: 'x' }), /may not write/);
  for (const secret of ['api key: sk-proj-abcdefghijklmnopqrstuv123456', 'password = hunter2', 'token Zx9Q2mLp7Rt4Vb8Nc1Kd5Hf3Gj6Ws0Ae']) {
    assert.throws(() => remember(w.repo, user, { scope: 'global', kind: 'note', text: secret }), /secret/, secret);
  }
  assert.ok(remember(w.repo, user, { scope: 'global', kind: 'note', text: 'see docs/plans/2026-12-13-agent-harness.md and lib/manager/project-manager.mjs' }), 'paths are not secrets');

  assert.equal(search(w.repo, pmA, 'payment module').length, 0, 'alpha cannot see beta memory');
  assert.equal(search(w.repo, pmB, 'payment module').length, 1);
  assert.equal(search(w.repo, user, 'payment').length, 1, 'the user sees everything');
  assert.equal(search(w.repo, pmA, 'security').length, 1, 'global memory is shared');
  assert.equal(search(w.repo, pmA, 'architect report').length, 0, 'execution memory only on request');
  assert.equal(search(w.repo, pmA, 'architect report', { scope: 'execution' }).length, 1);

  const grant = grantCrossProject(w.repo, { from: 'alpha', to: 'beta', hours: 1, reason: 'compare' });
  assert.equal(search(w.repo, pmA, 'payment module').length, 1, 'explicit grant');
  revokeGrant(w.repo, grant.id);
  assert.equal(search(w.repo, pmA, 'payment module').length, 0, 'revoked');
  grantCrossProject(w.repo, { from: 'alpha', to: 'beta', hours: 1, reason: 'compare' });
  w.clock.advance(2 * 3600e3);
  assert.equal(search(w.repo, pmA, 'payment module').length, 0, 'expired');

  const c = correct(w.repo, g.id, 'Security before speed and features, always');
  assert.equal(c.source, 'user');
  assert.equal(w.repo.collection('memory').get(g.id).status, 'superseded');
  assert.equal(search(w.repo, user, 'security')[0].id, c.id);
  forget(w.repo, c.id);
  assert.equal(search(w.repo, user, 'security features').length, 0);
  assert.equal(w.repo.collection('memory').get(c.id).text, '');
});

test('settings: validation and the effective config only restricts', () => {
  const w = world();
  assert.equal(loadSettings(w.central).manager.maxConcurrentTasks, 2);
  assert.throws(() => saveSettings(w.central, { manager: { maxConcurrentTasks: 9 } }), /1\.\.3/);
  assert.throws(() => saveSettings(w.central, { ai: { policy: { requireApprovalForDestructive: false } } }), /cannot be switched off/);
  const central = mergeConfig(DEFAULT_CONFIG, { policy: { providerAllowlist: ['claude', 'ollama'], allowBilledApi: false }, providers: { ollama: { enabled: true, models: [{ id: 'q', tier: 'fast' }] } } });
  const project = mergeConfig(DEFAULT_CONFIG, { policy: { providerAllowlist: ['claude'], allowBilledApi: true, localOnlyCategories: ['security'] }, limits: { maxTurns: 10 } });
  const eff = effectiveConfig(central, project);
  assert.equal(eff.policy.allowBilledApi, false, 'billing needs both');
  assert.deepEqual(eff.policy.providerAllowlist, ['claude']);
  assert.deepEqual(eff.policy.localOnlyCategories, ['security']);
  assert.equal(eff.limits.maxTurns, 10);
  assert.equal(eff.providers.ollama.enabled, true, 'machine setting from the central config');
  const off = effectiveConfig(central, mergeConfig(DEFAULT_CONFIG, { providers: { claude: { enabled: false } } }));
  assert.equal(off.providers.claude.enabled, false, 'a project can switch a provider off');
});

test('project AI config: a symlink out of the project (e.g. planted by the sandbox) is refused, fail closed', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'nb-cfg-'));
  try {
    const proj = path.join(root, 'p'); mkdirSync(path.join(proj, '.claude'), { recursive: true });
    writeFileSync(path.join(root, 'secret.json'), '{"policy":{"providerAllowlist":["claude"]}}');
    symlinkSync(path.join(root, 'secret.json'), path.join(proj, '.claude', 'harness.config.json'));
    const r = projectAiConfig(proj, {});
    assert.match(String(r.error), /symlink; refused/);
    assert.deepEqual(r.config.policy.providerAllowlist, []);
    rmSync(path.join(proj, '.claude', 'harness.config.json'));
    // A FIFO must not block the manager; a symlinked directory on the way is refused too.
    assert.equal(spawnSync('mkfifo', [path.join(proj, '.claude', 'harness.config.json')]).status, 0);
    assert.match(String(projectAiConfig(proj, {}).error), /not a regular file/);
    rmSync(path.join(proj, '.claude', 'harness.config.json'));
    const other = path.join(root, 'other', '.claude'); mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, 'harness.config.json'), '{}');
    const p2 = path.join(root, 'p2'); mkdirSync(p2); symlinkSync(other, path.join(p2, '.claude'));
    assert.match(String(projectAiConfig(p2, {}).error), /symlink; refused/);
    writeFileSync(path.join(proj, '.claude', 'harness.config.json'), '{"policy":{"providerAllowlist":["claude"]}}');
    assert.equal(projectAiConfig(proj, {}).error, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
