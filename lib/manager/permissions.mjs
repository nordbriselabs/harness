// @ts-check
/**
 * Project-level enforcement for specialist runs, in front of the Phase 1 tool layer:
 *
 *   specialist tool call → action class → specialist may? → project mode (deny/approve/allow)
 *     → approval for this task or this exact command → Phase 1 createToolbox (sandbox, guard
 *     decide(), destructive check, scrubbed environment, audit)
 *
 * Nothing here relaxes Phase 1: a call this layer allows still has to pass the guard. The tool
 * list the model sees contains only tools that are not denied, so a read-only project never
 * even offers a write tool.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCommand } from '../../hooks/shell.mjs';
import { realDeps } from '../../hooks/guard.mjs';
import { TOOL_DEFS, createToolbox, isDestructive } from '../tools.mjs';
import { isApproved, requestApproval, consume } from './approvals.mjs';
import { hashOf } from './repository.mjs';

/** @typedef {import('./repository.mjs').Repository} Repository */

const NETWORK_GIT = new Set(['push', 'fetch', 'pull', 'clone', 'ls-remote', 'remote', 'submodule']);
const NETWORK_PROGRAMS = new Set(['curl', 'wget', 'gh', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp', 'npx', 'pnpx', 'bunx', 'pipx', 'docker', 'podman', 'kubectl', 'aws', 'gcloud', 'az']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'deno', 'pip', 'pip3', 'uv', 'poetry', 'pdm', 'conda', 'mamba', 'cargo', 'go', 'gem', 'bundle', 'bundler', 'composer', 'mvn', 'gradle', 'dotnet', 'nuget', 'brew', 'apt', 'apt-get', 'dnf', 'yum', 'apk']);
const INSTALL = /^(install|i|add|ci|update|upgrade|up|publish|login|adduser|dlx|exec|get|mod|sync|lock|restore|fetch|download|tool|x)$/;
const MODIFY_PROGRAMS = new Set(['cp', 'mv', 'rm', 'rmdir', 'touch', 'mkdir', 'tee', 'ln', 'chmod', 'chown', 'truncate', 'dd', 'patch', 'unzip', 'tar', 'install']);
const MAX_APPROVABLE_COMMAND = 2000;

/** Classes of the words of one command segment. @param {{ words: string[], redirects: { fd: string, op: string, target: string }[] }} seg @returns {string[]} */
function segmentClasses(seg) {
  const words = seg.words.slice();
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift(); // FOO=1 cmd
  /** @type {string[]} */
  const out = [];
  for (const r of seg.redirects) if (r.op.includes('>') && !/^&?\d*$/.test(r.target) && r.target !== '/dev/null') out.push('modify');
  const names = words.map((w) => path.basename(w));
  const [prog = ''] = names;
  const sub = names.slice(1).filter((w) => !w.startsWith('-'));
  if (prog === 'git') out.push(NETWORK_GIT.has(sub[0] ?? '') ? 'network' : 'git');
  else if (NETWORK_PROGRAMS.has(prog)) out.push('network');
  else if (PACKAGE_MANAGERS.has(prog) && sub.some((w) => INSTALL.test(w))) out.push('network');
  else if (/^python[0-9.]*$/.test(prog) && names.includes('-m') && ['pip', 'ensurepip', 'venv', 'http.server'].includes(names[names.indexOf('-m') + 1] ?? '')) out.push('network');
  else if (MODIFY_PROGRAMS.has(prog) || (prog === 'sed' && names.some((w) => /^-[a-zA-Z]*i/.test(w)))) out.push('modify');
  else out.push('execute');
  return out;
}

/**
 * The action class of one tool call: read, execute, modify, git, network or destructive. Every
 * part of a chained command is classified; network wins over everything (it is never allowed),
 * then destructive, then modify, git, execute. Unparseable or over-long commands count as
 * destructive (they need a human look anyway).
 * @param {string} tool @param {any} args @returns {'read' | 'execute' | 'modify' | 'git' | 'network' | 'destructive'}
 */
export function classifyToolCall(tool, args) {
  const def = TOOL_DEFS[tool];
  if (!def) return 'destructive';
  if (def.permission === 'read') return 'read';
  if (def.permission === 'write') return 'modify';
  const command = String(args?.command ?? '');
  /** @type {Set<string>} */
  const classes = new Set();
  try {
    const parsed = parseCommand(command);
    for (const seg of parsed.segments) for (const c of segmentClasses(seg)) classes.add(c);
    if (parsed.expansions.length || parsed.subshell || parsed.heredoc || parsed.background) classes.add('destructive');
  } catch { return 'destructive'; }
  if (classes.has('network')) return 'network';
  if (isDestructive(command) || classes.has('destructive') || command.length > MAX_APPROVABLE_COMMAND) return 'destructive';
  for (const c of ['modify', 'git', 'execute']) if (classes.has(c)) return /** @type {any} */ (c);
  return 'execute';
}

/** The exact action a subtask approval covers. A change of any part invalidates the approval. @param {any} project @param {any} task @param {any} spec @param {string[]} classes @param {string[]} tools */
export function approvalAction(project, task, spec, classes, tools) {
  return { kind: 'specialist-run', projectId: project.id, taskId: task.id, params: { specialist: spec.name, classes, tools, description: task.description, path: project.location.path, runners: project.runners } };
}

/**
 * Is the task's approval still valid for exactly this run? It must be approved, and its hash
 * must match the action as it is now (project path, permissions-derived tools, runners, task
 * text). A task without a required approval is valid.
 * @param {Repository} repo @param {any} project @param {any} task @param {any} spec
 */
export function taskApprovalValid(repo, project, task, spec) {
  if (!task.approval?.required) return true;
  const a = task.approval.approvalId ? repo.collection('approvals').get(task.approval.approvalId) : null;
  if (!a || a.status !== 'approved') return false;
  return a.paramsHash === hashOf(approvalAction(project, task, spec, task.approval.classes, grantedTools(spec, project)));
}

/** Environment variables a command may see: an allowlist, never the founder's environment. */
const CMD_ENV_ALLOW = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM'];

/** Which classes a set of tools can produce (for task approvals and the tool list). @param {string[]} tools */
export function classesOfTools(tools) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const t of tools) {
    const p = TOOL_DEFS[t]?.permission;
    if (p === 'read') out.add('read');
    if (p === 'write') out.add('modify');
    if (p === 'exec') out.add('execute');
  }
  return [...out];
}

/**
 * Tools a specialist may get in a project: its capabilities, minus every tool whose class is
 * outside the specialist's access or denied by the project.
 * @param {{ capabilities: string[], access: string[] }} specialist @param {any} project
 */
export function grantedTools(specialist, project) {
  return specialist.capabilities.filter((t) => {
    const p = TOOL_DEFS[t]?.permission;
    const cls = p === 'read' ? 'read' : p === 'write' ? 'modify' : p === 'exec' ? 'execute' : null;
    return cls !== null && specialist.access.includes(cls) && project.permissions[cls] !== 'deny';
  });
}

/** Classes of a specialist run that need a task approval up front (mode approve). @param {string[]} tools @param {any} project */
export function classesNeedingApproval(tools, project) {
  // execute means arbitrary code (tests, scripts): it always needs the approval of the run.
  return classesOfTools(tools).filter((c) => project.permissions[c] === 'approve' || (c === 'execute' && project.permissions[c] !== 'deny'));
}

/**
 * The guarded toolbox of one specialist run in one project.
 * @param {{ repo: Repository, project: any, task: any, specialist: { name: string, capabilities: string[], access: string[] },
 *           env: Record<string, string | undefined>, keyVars: string[], maxOutput?: number, executionId: string, guardDeps?: any, approvedClasses?: string[],
 *           exec?: (a: { command: string, timeoutMs: number, signal?: AbortSignal }) => Promise<{ ok: boolean, output: string }> }} o
 *   exec: where commands run (the sandbox runner on the server); without it, as in Phase 1.
 */
export function createProjectToolbox(o) {
  const { repo, project, task, specialist } = o;
  if (project.location?.type !== 'local') throw new Error(`project ${project.id} has no local working directory on this runner`);
  const root = project.location.path;
  const tools = grantedTools(specialist, project);
  // Commands get a HOME of their own: code a specialist runs does not find the founder's
  // credential store or other projects through ~ (absolute paths remain the documented limit).
  const home = mkdtempSync(path.join(tmpdir(), 'nb-run-'));
  // Built from an allowlist: tokens and keys of the founder's environment never reach a command.
  /** @type {Record<string, string | undefined>} */
  const cmdEnv = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'), TMPDIR: home, CI: '1' };
  for (const k of CMD_ENV_ALLOW) if (o.env[k] !== undefined) cmdEnv[k] = o.env[k];
  const guardDeps = o.guardDeps ?? { ...realDeps(root), env: { ...o.env, HARNESS_AUTONOMOUS: '1' } };
  /** @type {string | null} */
  let destructiveApproval = null;
  const inner = createToolbox({
    projectDir: root, allowed: tools, env: cmdEnv, keyVars: o.keyVars, maxOutput: o.maxOutput,
    agent: specialist.name, runId: o.executionId, guardDeps, exec: o.exec,
    audit: (r) => repo.record('tool', { ...r, projectId: project.id, taskId: task.id, executionId: o.executionId }),
    // Phase 1 accepts only a literal true. It is true only for the exact command approved below.
    approve: async () => destructiveApproval !== null,
  });
  // Granted classes count only while the task's approval is still valid for exactly this run.
  const approvedClasses = new Set(o.approvedClasses ?? (taskApprovalValid(repo, project, task, specialist) ? task.approval?.grantedClasses ?? [] : []));
  /** @type {{ tool: string, class: string, decision: string, target: string, ok?: boolean }[]} */
  const calls = [];

  return {
    names: () => inner.names(),
    specs: () => inner.specs(),
    calls,
    home,
    /** @param {string} name @param {any} args @param {{ signal?: AbortSignal }} [ctx] */
    async execute(name, args, ctx = {}) {
      const cls = classifyToolCall(name, args);
      const target = typeof args?.path === 'string' ? args.path : typeof args?.command === 'string' ? args.command.slice(0, 200) : '';
      const deny = (/** @type {string} */ why, /** @type {string} */ decision = 'denied') => {
        calls.push({ tool: name, class: cls, decision, target, ok: false });
        repo.record('policy', { projectId: project.id, taskId: task.id, executionId: o.executionId, specialist: specialist.name, tool: name, class: cls, decision, reason: why, target });
        return { ok: false, output: why, verdict: /** @type {const} */ ('denied') };
      };
      if (!tools.includes(name)) return deny(`tool ${name} is not available to ${specialist.name} in project ${project.id}`);
      const mode = project.permissions[cls] ?? 'deny';
      if (mode === 'deny') return deny(`project ${project.id} denies ${cls} actions${cls === 'network' ? ' (no network traffic in Phase 2)' : ''}`);
      const classOk = cls === 'destructive' ? specialist.access.includes('execute') : specialist.access.includes(cls);
      if (!classOk) return deny(`${specialist.name} may not perform ${cls} actions`);
      destructiveApproval = null;
      if (cls === 'destructive') {
        const action = { kind: 'destructive-command', projectId: project.id, taskId: task.id, params: { command: String(args.command), cwd: root } };
        const ok = isApproved(repo, action);
        if (!ok) {
          const a = requestApproval(repo, {
            action, by: `specialist:${specialist.name}`, singleUse: true,
            // The full command, never a shortened one: the user approves exactly what runs.
            explanation: { what: `Zerstörerischen Befehl in ${project.name} ausführen (vollständiger Befehl unten)`, command: String(args.command), project: project.id, systems: ['lokales Dateisystem'], files: [root], cost: 'none', reversible: false, actionClass: 'destructive' },
          });
          return deny(`destructive action: waiting for the user's approval ${a.id}; do not retry it, continue without it or report it`, 'waiting_for_approval');
        }
        destructiveApproval = ok.id;
        consume(repo, ok.id);
      } else if (mode === 'approve' && !approvedClasses.has(cls)) {
        return deny(`${cls} actions in project ${project.id} need the user's approval of this task first; report what you would do`, 'waiting_for_approval');
      } else if (cls === 'execute' && !approvedClasses.has('execute')) {
        return deny(`running commands in project ${project.id} needs the user's approval of this run (it executes project code); report what you would run`, 'waiting_for_approval');
      }
      const r = await inner.execute(name, args, ctx);
      destructiveApproval = null;
      calls.push({ tool: name, class: cls, decision: r.verdict, target, ok: r.ok });
      return r;
    },
  };
}
