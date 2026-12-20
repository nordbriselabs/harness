// @ts-check
/**
 * The project manager: one logical manager per registered project, persistent but not a
 * running process. Each call to `advanceProjectTask` moves one project task forward and
 * checkpoints into the task record, so work resumes after a restart exactly where it stopped:
 *
 *   1 load instructions · 2 load memory · 3 inspect state · 4 existing tasks   (step "prepared")
 *   5 plan · 6 delegate                                                         (step "delegated")
 *   7 monitor (each tick) · 8 verify · 9 update memory · 10 report              (step "reported")
 *
 * It works only in its own project: its memory principal is project-scoped, its specialists'
 * tools are rooted in the project directory, and it cannot change global policy (permissions
 * come from the registry, models from the central ∩ project policy).
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { loadInstructions } from '../instructions.mjs';
import { requestApproval } from './approvals.mjs';
import { remember, search } from './memory.mjs';
import { approvalAction, classesNeedingApproval, grantedTools } from './permissions.mjs';
import { touch } from './registry.mjs';
import { createTask, transition, children, TERMINAL } from './tasks.mjs';

/** @typedef {import('./repository.mjs').Repository} Repository */

/** Specialists per kind of objective, with dependencies between them (by name). */
export const TEMPLATES = {
  analysis: [
    { specialist: 'architect', focus: 'Find the biggest architectural and technical risks of this project.' },
    { specialist: 'security-reviewer', focus: 'Find the biggest security and data-protection risks of this project.' },
    { specialist: 'testing', focus: 'Assess how well this project is tested and which critical paths have no tests.' },
  ],
  improvement: [
    { specialist: 'developer', focus: 'Make the requested change.' },
    { specialist: 'code-reviewer', focus: 'Review the change the developer made for correctness and tests.', after: ['developer'] },
    { specialist: 'testing', focus: 'Run the project checks after the change and report the real result.', after: ['developer'] },
  ],
  'release-prep': [
    { specialist: 'testing', focus: 'Check whether the project is ready for a release: run or assess the checks.' },
    { specialist: 'documentation', focus: 'Check README and changelog against the code; draft release notes as findings (do not write files).' },
    { specialist: 'code-reviewer', focus: 'Find open correctness problems that should block a release.' },
  ],
  comparison: [
    { specialist: 'architect', focus: 'Describe the architecture of this project (structure, layers, dependencies, data flow) and its main risks, so it can be compared with another project.' },
  ],
  research: [
    { specialist: 'research', focus: 'Answer the question from the project itself, with sources.' },
  ],
};

/** Read-only look at the project: size, top level, Git branch and state. @param {any} project */
export function inspectProject(project) {
  const root = project.location.path;
  /** @type {any} */
  const state = { files: 0, topLevel: [], git: null, languages: {} };
  const walk = (/** @type {string} */ dir, /** @type {number} */ depth) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (state.files > 5000 || e.name === '.git' || e.name === 'node_modules' || e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (depth === 0) state.topLevel.push(e.isDirectory() ? `${e.name}/` : e.name);
      if (e.isDirectory()) { if (depth < 8) walk(full, depth + 1); } else {
        state.files += 1;
        const ext = path.extname(e.name).slice(1).toLowerCase() || '(none)';
        state.languages[ext] = (state.languages[ext] ?? 0) + 1;
      }
    }
  };
  walk(root, 0);
  state.topLevel = state.topLevel.sort().slice(0, 40);
  if (project.location.git) {
    // The working copy may have been written by sandboxed code: never let its git config run
    // programs here (fsmonitor, hooks), never enter submodules (their git dirs can be the
    // sandbox's), and do not write the index (no optional locks).
    const git = (/** @type {string[]} */ a) => { try { return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false', '-c', 'submodule.recurse=false', '-c', 'diff.ignoreSubmodules=all', ...a], { cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } }).trim(); } catch { return null; } };
    state.git = { branch: git(['rev-parse', '--abbrev-ref', 'HEAD']), head: git(['rev-parse', '--short', 'HEAD']), dirty: (git(['status', '--porcelain', '--ignore-submodules=all']) ?? '').split('\n').filter(Boolean).length };
  }
  return state;
}

/**
 * @param {{ repo: Repository, specialists: Map<string, any>, settings: any, by?: string }} ctx
 * @param {any} task a project task
 * @returns {boolean} whether anything changed
 */
export function advanceProjectTask(ctx, task) {
  const { repo } = ctx;
  if (TERMINAL.has(task.status) || task.status === 'failed' || task.status === 'blocked') return false;
  const project = repo.collection('projects').get(task.projectId);
  const by = `pm:${task.projectId}`;
  const principal = /** @type {const} */ ({ role: 'project-manager', projectId: task.projectId });
  if (!project || project.status === 'removed') {
    transition(repo, task.id, 'cancelled', { by, reason: 'project is no longer registered' });
    return true;
  }
  if (project.status === 'paused') return false;
  const pm = task.data?.pm ?? { step: 'new' };

  // Steps 1–4: instructions, memory, state, existing tasks.
  if (pm.step === 'new') {
    const instr = loadInstructions(project.location.path);
    const memories = search(repo, principal, `${task.title} ${task.description}`, { limit: 8 });
    const state = inspectProject(project);
    const open = repo.collection('tasks').list((t) => t.projectId === project.id && t.level === 'project' && t.id !== task.id && !TERMINAL.has(t.status));
    const context = {
      instructions: instr.sources.map((s) => s.file), instructionWarnings: instr.warnings,
      memory: memories.map((m) => ({ id: m.id, kind: m.kind, text: m.text.slice(0, 300) })),
      state, openProjectTasks: open.map((t) => ({ id: t.id, title: t.title, status: t.status })),
    };
    try {
      remember(repo, principal, { scope: 'execution', projectId: project.id, taskId: task.id, kind: 'plan', text: `context: ${state.files} files, instructions ${context.instructions.join(', ') || 'none'}, ${memories.length} memory entries, ${open.length} other open project tasks${state.git ? `, git ${state.git.branch}@${state.git.head} (${state.git.dirty} changed files)` : ''}` });
    } catch { /* execution memory is best effort */ }
    transition(repo, task.id, 'planned', { by, reason: 'context loaded (instructions, memory, state, existing tasks)', patch: { data: { ...task.data, pm: { step: 'prepared', context } } } });
    return true;
  }

  // Steps 5–6: plan and delegate.
  if (pm.step === 'prepared') {
    const kind = task.kind ?? 'analysis';
    const template = /** @type {any[]} */ (/** @type {any} */ (TEMPLATES)[kind] ?? TEMPLATES.analysis);
    const allowed = project.managerConfig.specialists;
    /** @type {Record<string, string>} */
    const ids = {};
    /** @type {string[]} */
    const skipped = [];
    const memoryText = (pm.context?.memory ?? []).map((/** @type {any} */ m) => `- (${m.kind}) ${m.text}`).join('\n');
    const checks = project.managerConfig.checks.map((/** @type {any} */ c) => `${c.name}: \`${c.command}\``).join(', ');
    for (const step of template) {
      const spec = ctx.specialists.get(step.specialist);
      if (!spec || (allowed && !allowed.includes(spec.name))) { skipped.push(step.specialist); continue; }
      const tools = grantedTools(spec, project);
      const needs = classesNeedingApproval(tools, project);
      const description = [
        `Objective from the user (via the Central Manager): ${task.description || task.title}`,
        `Your part: ${step.focus}`,
        checks ? `Project checks: ${checks}.` : 'The project defines no checks.',
        `Tools you have here: ${tools.join(', ') || 'none'}.`,
      ].join('\n');
      const st = createTask(repo, {
        level: 'subtask', kind, title: `${spec.name}: ${task.title}`.slice(0, 300), description, parentId: task.id, projectId: project.id,
        assignedManager: by, assignedSpecialist: spec.name, priority: task.priority,
        dependencies: (step.after ?? []).map((/** @type {string} */ n) => ids[n]).filter(Boolean),
        approval: { required: needs.length > 0, approvalId: null, classes: needs, grantedClasses: [] },
        data: { memoryText },
      }, { by, reason: 'planned by the project manager' });
      ids[spec.name] = st.id;
      if (needs.length) {
        const action = approvalAction(project, st, spec, needs, tools);
        const a = requestApproval(repo, {
          action, by, ttlMs: ctx.settings.manager.approvalTtlHours * 3600e3,
          explanation: {
            what: `${spec.name} darf in ${project.name} ${needs.map(classLabel).join(' und ')} (${tools.join(', ')})`,
            project: project.id, systems: ['lokales Dateisystem', ...(needs.includes('execute') ? ['Befehle im Projekt (unter dem Guard): sie führen Projektcode mit deinen Benutzerrechten aus'] : [])],
            files: [project.location.path], cost: 'none', reversible: !needs.includes('git') && project.location.git === true, actionClass: needs.join('+'),
          },
        });
        transition(repo, st.id, 'waiting_for_approval', { by, reason: `needs approval ${a.id} for ${needs.join(', ')}`, patch: { approval: { ...st.approval, approvalId: a.id } } });
      } else {
        transition(repo, st.id, 'queued', { by, reason: 'delegated to specialist' });
      }
    }
    if (!Object.keys(ids).length) {
      transition(repo, task.id, 'failed', { by, reason: `no specialist is allowed in this project for ${kind} (skipped: ${skipped.join(', ')})` });
      return true;
    }
    transition(repo, task.id, 'running', { by, reason: `delegated to ${Object.keys(ids).join(', ')}${skipped.length ? `; not allowed here: ${skipped.join(', ')}` : ''}`, patch: { data: { ...task.data, pm: { ...pm, step: 'delegated', subtasks: ids, skipped } } } });
    touch(repo, project.id);
    return true;
  }

  // Steps 7–10: monitor, verify, remember, report.
  if (pm.step === 'delegated') {
    const subs = children(repo, task.id);
    if (!subs.every((s) => TERMINAL.has(s.status) || s.status === 'failed')) return false;
    const done = subs.filter((s) => s.status === 'completed' && s.verification?.status === 'verified');
    const notDone = subs.filter((s) => !done.includes(s));
    const findings = done.flatMap((s) => (s.result?.findings ?? []).map((/** @type {any} */ f) => ({ ...f, specialist: s.assignedSpecialist })));
    for (const f of findings.filter((/** @type {any} */ x) => ['high', 'critical'].includes(x.severity)).slice(0, 10)) {
      const text = `${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}: ${f.recommendation ?? ''}`.slice(0, 600);
      if (search(repo, principal, text, { projectId: project.id, scope: 'project', limit: 3 }).some((m) => m.text === text)) continue;
      try { remember(repo, principal, { scope: 'project', projectId: project.id, kind: 'discovery', text, tags: [f.severity, f.specialist], source: 'agent' }); } catch { /* secret-like text is not stored */ }
    }
    const report = {
      projectId: project.id, projectName: project.name,
      specialists: subs.map((s) => ({ name: s.assignedSpecialist, status: s.status, verification: s.verification?.status ?? 'pending', summary: s.result?.summary ?? null, reason: s.status === 'completed' ? null : (s.blockedReason ?? s.history.at(-1)?.reason ?? null), provider: s.route ? `${s.route.provider}/${s.route.model}` : null })),
      findings, skipped: pm.skipped ?? [],
    };
    const evidence = done.map((s) => s.executions.at(-1)).filter(Boolean);
    const allVerified = notDone.length === 0 && evidence.length === done.length && done.length > 0;
    repo.record('pm.report', { projectId: project.id, taskId: task.id, verified: done.length, notVerified: notDone.length });
    touch(repo, project.id);
    const patch = { result: report, data: { ...task.data, pm: { ...pm, step: 'reported' } }, verification: { status: allVerified ? 'verified' : 'failed', checks: subs.map((s) => `${s.assignedSpecialist}: ${s.status}/${s.verification?.status}`), evidence: allVerified ? evidence : [] } };
    if (allVerified) transition(repo, task.id, 'completed', { by, reason: `all ${done.length} specialist results verified`, evidence: { executions: evidence }, patch });
    else transition(repo, task.id, 'failed', { by, reason: `${notDone.length} of ${subs.length} specialist tasks not completed and verified`, patch });
    return true;
  }
  return false;
}

/** @param {string} c */
export function classLabel(c) {
  return ({ modify: 'Dateien ändern', execute: 'Befehle ausführen', git: 'Git-Operationen ausführen', read: 'lesen' })[c] ?? c;
}

export { approvalAction };
