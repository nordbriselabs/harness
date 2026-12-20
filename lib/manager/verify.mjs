// @ts-check
/**
 * Verification of specialist results. Nothing an agent says is taken on trust:
 *
 * - the run ended normally and the final answer is the JSON report;
 * - the agent really looked: at least one successful read, and every file it claims to have
 *   inspected appears in its own tool log;
 * - every finding that cites a file points to an existing project file, a line inside it and,
 *   if it quotes evidence, a quote that is really in that file;
 * - when the agent changed files, the project's checks are run (through the guarded tool layer)
 *   and must pass.
 *
 * The result is `verified` only when every check passed. Unverifiable work is reported as such.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** @param {string} s */
const norm = (s) => s.replace(/\s+/g, ' ').trim();

/**
 * @param {string} root project root (realpath) @param {string} rel
 * @returns {string | null} absolute path inside the project, or null
 */
function inside(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return null;
  const abs = path.resolve(root, rel);
  if (!existsSync(abs)) return null;
  const real = realpathSync(abs);
  const r = path.relative(root, real);
  if (r.startsWith('..') || path.isAbsolute(r)) return null;
  return statSync(real).isFile() ? real : null;
}

const FINGERPRINT_LIMIT = 20000;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

/**
 * Size and modification time of every project file (without .git and node_modules), to see
 * what a command changed. `null` when the project is too large to fingerprint.
 * @param {string} root @returns {Map<string, string> | null}
 */
export function fingerprint(root) {
  /** @type {Map<string, string>} */
  const out = new Map();
  const stack = [''];
  while (stack.length) {
    const rel = /** @type {string} */ (stack.pop());
    let entries;
    try { entries = readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(r); continue; }
      if (out.size >= FINGERPRINT_LIMIT) return null;
      try { const st = lstatSync(path.join(root, r)); out.set(r, `${st.size}:${st.mtimeMs}`); } catch { /* vanished */ }
    }
  }
  return out;
}

/** Files that differ between two fingerprints (added, removed or changed). @param {Map<string, string> | null} a @param {Map<string, string> | null} b */
export function changedFiles(a, b) {
  if (!a || !b) return ['(unbekannt: Projekt zu groß für den Vergleich)'];
  const out = [];
  for (const [k, v] of b) if (a.get(k) !== v) out.push(k);
  for (const k of a.keys()) if (!b.has(k)) out.push(k);
  return out.sort();
}

/** @param {string} root @param {string} p */
const relOf = (root, p) => path.relative(root, path.resolve(root, p)).split(path.sep).join('/');

/** A quote must be this long (normalized) to count as evidence. */
const MIN_EVIDENCE = 8;

/**
 * @param {{ root: string, run: { ok: boolean, stopReason: string }, report: any, reportProblems: string[],
 *           calls: { tool: string, decision: string, target: string, ok?: boolean }[], executionId: string,
 *           changed?: string[], checksUnavailable?: string,
 *           runChecks?: () => Promise<{ name: string, ok: boolean, output: string }[]> }} o
 */
export async function verifyExecution(o) {
  /** @type {{ name: string, ok: boolean, detail: string }[]} */
  const checks = [];
  const add = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail) => checks.push({ name, ok, detail });
  add('run finished', o.run.ok, o.run.ok ? `stop: ${o.run.stopReason}` : `stopped: ${o.run.stopReason}`);
  add('report format', o.report !== null && o.reportProblems.length === 0, o.reportProblems.join('; ') || 'JSON report as specified');
  // A call counts only when it was allowed AND succeeded: reading a missing file is no inspection.
  const succeeded = (/** @type {{ decision: string, ok?: boolean }} */ c) => c.decision === 'allowed' && c.ok !== false;
  const reads = o.calls.filter((c) => ['read_file', 'list_files', 'search'].includes(c.tool) && succeeded(c));
  add('inspected the project', reads.length > 0, `${reads.length} successful read operations`);
  const readFiles = new Set(o.calls.filter((c) => c.tool === 'read_file' && succeeded(c)).map((c) => relOf(o.root, c.target)));

  if (o.report && Array.isArray(o.report.filesInspected)) {
    const claimed = o.report.filesInspected.filter((/** @type {unknown} */ f) => typeof f === 'string').map((/** @type {string} */ f) => relOf(o.root, f));
    const unread = claimed.filter((/** @type {string} */ f) => !readFiles.has(f));
    add('claimed reads are in the tool log', unread.length === 0, unread.length ? `claimed but never read: ${unread.slice(0, 5).join(', ')}` : `${claimed.length} files, all read`);
  }
  /** @type {any[]} */
  const verifiedFindings = [];
  /** @type {string[]} */
  const bad = [];
  for (const f of (o.report && Array.isArray(o.report.findings) ? o.report.findings : [])) {
    if (!f || typeof f !== 'object') continue;
    if (f.file === undefined || f.file === null || f.file === '') { verifiedFindings.push({ ...f, cited: false }); continue; }
    const abs = inside(o.root, String(f.file));
    if (!abs) { bad.push(`${f.file}: no such file in the project`); continue; }
    const lines = readFileSync(abs, 'utf8').split('\n');
    if (f.line !== undefined && (f.line < 1 || f.line > lines.length)) { bad.push(`${f.file}:${f.line}: line outside the file (${lines.length} lines)`); continue; }
    if (typeof f.evidence === 'string' && f.evidence.trim()) {
      const quote = norm(f.evidence);
      if (quote.length < MIN_EVIDENCE) { bad.push(`${f.file}: quoted evidence too short (at least ${MIN_EVIDENCE} characters)`); continue; }
      // With a line, the quote must be at that line (±1), not just anywhere in the file.
      const span = f.evidence.split('\n').length;
      const near = Number.isInteger(f.line) ? lines.slice(Math.max(0, f.line - 2), f.line - 1 + span + 1) : lines;
      if (!norm(near.join('\n')).includes(quote)) { bad.push(`${f.file}${f.line ? `:${f.line}` : ''}: quoted evidence not found ${f.line ? 'at that line' : 'in the file'}`); continue; }
    } else if (!readFiles.has(relOf(o.root, String(f.file)))) { bad.push(`${f.file}: cited without evidence and never read`); continue; }
    verifiedFindings.push({ ...f, file: relOf(o.root, String(f.file)), cited: true });
  }
  add('citations', bad.length === 0, bad.length ? bad.slice(0, 5).join('; ') : `${verifiedFindings.filter((f) => f.cited).length} cited findings checked against the files`);

  // Changed files: by the write tools and, from the before/after fingerprint, by commands.
  const changed = [...new Set([...o.calls.filter((c) => ['write_file', 'edit_file'].includes(c.tool) && succeeded(c)).map((c) => relOf(o.root, c.target)), ...(o.changed ?? [])])];
  if (changed.length) {
    add('changes recorded', true, `${changed.length} changed: ${changed.slice(0, 8).join(', ')}${changed.length > 8 ? ' …' : ''}`);
    if (!o.runChecks) add('project checks', false, `files were changed but the project checks cannot run here (${o.checksUnavailable ?? 'running commands is not approved for this run'}): unverified`);
    else {
      const results = await o.runChecks();
      if (!results.length) add('project checks', false, 'files were changed but the project defines no checks (managerConfig.checks): unverified');
      for (const r of results) add(`check ${r.name}`, r.ok, r.output.slice(-300));
    }
  }
  const ok = checks.every((c) => c.ok);
  return {
    status: ok ? 'verified' : 'failed',
    checks,
    evidence: ok ? [o.executionId, ...[...readFiles].slice(0, 50).map((f) => `read:${f}`)] : [],
    findings: verifiedFindings,
  };
}
