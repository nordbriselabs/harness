// @ts-check
/**
 * Execution kind C: a coding CLI (Claude Code or Codex) on the user's own computer, with the
 * user's own sign-in to that CLI (their subscription, the officially supported way). The manager
 * sends only the task; the runner
 *
 *   1. accepts only repositories the user allowed on this runner (`allow-repo owner/name <dir>`);
 *      nothing else on the computer is touched;
 *   2. fetches the task branch (created by the manager) into a temporary git worktree;
 *   3. runs the CLI there, non-interactive, with file tools only (no shell for the agent);
 *   4. commits and pushes ONLY to that task branch, with the user's own git credentials; changes
 *      to .github/ are refused; never merges;
 *   5. removes the worktree.
 *
 * Every program is started with an argument list (no shell). The prompt goes in on stdin.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const BRANCH = /^nordbrise\/[a-z0-9-]{1,150}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/**
 * @param {string} bin @param {string[]} args
 * @param {{ cwd: string, input?: string, signal?: AbortSignal, timeoutMs?: number, onLine?: (l: string) => void }} o
 * @returns {Promise<{ code: number | null, out: string }>}
 */
function run(bin, args, o) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    let out = '';
    let partial = '';
    const add = (/** @type {Buffer} */ d) => {
      const s = d.toString('utf8');
      if (out.length < 400_000) out += s;
      if (o.onLine) { partial += s; const ls = partial.split('\n'); partial = ls.pop() ?? ''; for (const l of ls) o.onLine(l); }
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const kill = () => child.kill('SIGTERM');
    const timer = setTimeout(kill, o.timeoutMs ?? 10 * 60e3);
    o.signal?.addEventListener('abort', kill, { once: true });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`${path.basename(bin)}: ${e.message}`)); });
    child.on('close', (code) => { clearTimeout(timer); o.signal?.removeEventListener('abort', kill); if (partial && o.onLine) o.onLine(partial); resolve({ code, out }); });
    child.stdin.end(o.input ?? '');
  });
}

/** The CLI command line. @param {'claude' | 'codex'} cli @param {Record<string, string>} bins */
export function cliCommand(cli, bins = {}) {
  if (cli === 'claude') return { bin: bins.claude ?? 'claude', args: ['-p', '--output-format', 'text', '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Glob,Grep'] };
  if (cli === 'codex') return { bin: bins.codex ?? 'codex', args: ['exec', '--sandbox', 'workspace-write', '--color', 'never', '-'] };
  throw new Error('unknown CLI');
}

/**
 * @param {{ payload: any, repos: Record<string, string>, cli?: Record<string, string>, signal?: AbortSignal, onLine?: (l: string) => void }} o
 * @returns {Promise<{ ok: boolean, summary?: string, pushed?: boolean, error?: string, output?: string }>}
 */
export async function runCliAgent(o) {
  const p = o.payload ?? {};
  if (!REPO.test(String(p.repo))) return { ok: false, error: 'invalid repository' };
  if (!BRANCH.test(String(p.branch))) return { ok: false, error: 'only nordbrise/ task branches are worked on' };
  const dir = o.repos[p.repo];
  if (!dir) return { ok: false, error: `repository ${p.repo} is not allowed on this runner (node bin/runner.mjs allow-repo ${p.repo} <dir>)` };
  const { bin, args } = cliCommand(p.cli, o.cli ?? {});
  const git = (/** @type {string[]} */ a, /** @type {string} */ cwd) => run('git', a, { cwd, signal: o.signal, timeoutMs: 5 * 60e3 });
  const wt = mkdtempSync(path.join(tmpdir(), 'nordbrise-wt-'));
  rmSync(wt, { recursive: true, force: true });
  let added = false;
  try {
    const f = await git(['fetch', '--no-tags', 'origin', `refs/heads/${p.branch}`], dir);
    if (f.code !== 0) return { ok: false, error: `git fetch of ${p.branch} failed`, output: f.out.slice(-2000) };
    const w = await git(['worktree', 'add', '--detach', wt, 'FETCH_HEAD'], dir);
    if (w.code !== 0) return { ok: false, error: 'git worktree add failed', output: w.out.slice(-2000) };
    added = true;
    o.onLine?.(`${path.basename(bin)} runs in a worktree of ${p.repo} (${p.branch})`);
    const r = await run(bin, args, { cwd: wt, input: String(p.prompt ?? ''), signal: o.signal, timeoutMs: Math.min(Number(p.maxMinutes) || 60, 360) * 60e3, onLine: o.onLine });
    if (o.signal?.aborted) return { ok: false, error: 'cancelled', summary: r.out.slice(-8000) };
    if (r.code !== 0) return { ok: false, error: `${path.basename(bin)} ended with exit ${r.code}`, summary: r.out.slice(-8000) };
    await git(['add', '-A'], wt);
    const names = (await git(['diff', '--cached', '--name-only'], wt)).out.split('\n').filter(Boolean);
    if (!names.length) return { ok: true, summary: r.out.slice(-8000), pushed: false };
    if (names.some((n) => n.startsWith('.github/'))) return { ok: false, error: 'the agent changed .github/; nothing was pushed', summary: r.out.slice(-8000) };
    const c = await git(['commit', '-q', '-m', `nordbrise: ${String(p.taskId ?? 'task').slice(0, 40)}`], wt);
    if (c.code !== 0) return { ok: false, error: 'git commit failed', output: c.out.slice(-2000) };
    const push = await git(['push', 'origin', `HEAD:refs/heads/${p.branch}`], wt);
    if (push.code !== 0) return { ok: false, error: 'git push failed', output: push.out.slice(-2000) };
    return { ok: true, summary: r.out.slice(-8000), pushed: true };
  } finally {
    if (added) await git(['worktree', 'remove', '--force', wt], dir).catch(() => {});
    rmSync(wt, { recursive: true, force: true });
  }
}
