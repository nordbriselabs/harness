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

/** @typedef {import('./repository.mjs').Repository} Repository */

const NETWORK_GIT = new Set(['push', 'fetch', 'pull', 'clone', 'ls-remote', 'remote', 'submodule']);
const NETWORK_PROGRAMS = new Set(['curl', 'wget', 'gh', 'ssh', 'scp', 'rsync', 'nc', 'ncat', 'telnet', 'ftp', 'npx', 'pnpx', 'bunx']);
const INSTALL = /^(install|i|add|ci|update|upgrade|up|publish|login|adduser|dlx|exec)$/;

/**
 * The action class of one tool call: read, execute, modify, git, network or destructive.
 * Unparseable commands count as destructive (they need a human look anyway).
 * @param {string} tool @param {any} args @returns {'read' | 'execute' | 'modify' | 'git' | 'network' | 'destructive'}
 */
export function classifyToolCall(tool, args) {
  const def = TOOL_DEFS[tool];
  if (!def) return 'destructive';
  if (def.permission === 'read') return 'read';
  if (def.permission === 'write') return 'modify';
  const command = String(args?.command ?? '');
  if (isDestructive(command)) return 'destructive';
  let segments;
  try { segments = parseCommand(command).segments; } catch { return 'destructive'; }
  /** @type {Set<string>} */
  const classes = new Set();
  for (const s of segments) {
    const [prog = '', sub = '', third = ''] = s.words.map((w) => path.basename(w));
    if (prog === 'git') classes.add(NETWORK_GIT.has(sub) ? 'network' : 'git');
    else if (NETWORK_PROGRAMS.has(prog)) classes.add('network');
    else if (['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'cargo', 'go', 'gem', 'composer'].includes(prog) && (INSTALL.test(sub) || (sub === 'run' && INSTALL.test(third)) || (prog === 'go' && ['get', 'install', 'mod'].includes(sub)))) classes.add('network');
    else classes.add('execute');
  }
  for (const c of ['network', 'git', 'execute']) if (classes.has(c)) return /** @type {any} */ (c);
  return 'execute';
}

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
  return classesOfTools(tools).filter((c) => project.permissions[c] === 'approve');
}

/**
 * The guarded toolbox of one specialist run in one project.
 * @param {{ repo: Repository, project: any, task: any, specialist: { name: string, capabilities: string[], access: string[] },
 *           env: Record<string, string | undefined>, keyVars: string[], maxOutput?: number, executionId: string, guardDeps?: any }} o
 */
export function createProjectToolbox(o) {
  const { repo, project, task, specialist } = o;
  if (project.location?.type !== 'local') throw new Error(`project ${project.id} has no local working directory on this runner`);
  const root = project.location.path;
  const tools = grantedTools(specialist, project);
  // Commands get a HOME of their own: code a specialist runs does not find the founder's
  // credential store or other projects through ~ (absolute paths remain the documented limit).
  const home = mkdtempSync(path.join(tmpdir(), 'nb-run-'));
  const cmdEnv = { ...o.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), NORDBRISE_MANAGER_DIR: undefined, HARNESS_STATE_DIR: undefined };
  const guardDeps = o.guardDeps ?? { ...realDeps(root), env: { ...o.env, HARNESS_AUTONOMOUS: '1' } };
  /** @type {string | null} */
  let destructiveApproval = null;
  const inner = createToolbox({
    projectDir: root, allowed: tools, env: cmdEnv, keyVars: o.keyVars, maxOutput: o.maxOutput,
    agent: specialist.name, runId: o.executionId, guardDeps,
    audit: (r) => repo.record('tool', { ...r, projectId: project.id, taskId: task.id, executionId: o.executionId }),
    // Phase 1 accepts only a literal true. It is true only for the exact command approved below.
    approve: async () => destructiveApproval !== null,
  });
  const approvedClasses = new Set(task.approval?.grantedClasses ?? []);
  /** @type {{ tool: string, class: string, decision: string, target: string }[]} */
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
        calls.push({ tool: name, class: cls, decision, target });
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
            explanation: { what: `Zerstörerischen Befehl ausführen: ${String(args.command).slice(0, 160)}`, project: project.id, systems: ['lokales Dateisystem'], files: [root], cost: 'none', reversible: false, actionClass: 'destructive' },
          });
          return deny(`destructive action: waiting for the user's approval ${a.id}; do not retry it, continue without it or report it`, 'waiting_for_approval');
        }
        destructiveApproval = ok.id;
        consume(repo, ok.id);
      } else if (mode === 'approve' && !approvedClasses.has(cls)) {
        return deny(`${cls} actions in project ${project.id} need the user's approval of this task first; report what you would do`, 'waiting_for_approval');
      }
      const r = await inner.execute(name, args, ctx);
      destructiveApproval = null;
      calls.push({ tool: name, class: cls, decision: r.verdict, target });
      return r;
    },
  };
}
