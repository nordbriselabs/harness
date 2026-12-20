// @ts-check
/**
 * Specialist agents: provider-neutral definitions in `specialists/<name>.md` of the harness
 * (reviewed like code) and, optionally, the founder's own in `<central dir>/specialists/`.
 * Never from a project directory: files there can be written by agents, and a definition sets
 * an agent's rights and instructions.
 *
 * Frontmatter: name, description, category (router category), capabilities (harness tool
 * names), access (action classes the specialist may ever perform), optional minTier.
 * Every specialist answers with the same JSON report, which verification checks.
 */
import { existsSync, readdirSync, readFileSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATEGORIES, TIERS } from '../config.mjs';
import { TOOL_DEFS } from '../tools.mjs';

export const HARNESS_SPECIALISTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'specialists');
const ACCESS = ['read', 'execute', 'modify', 'git'];

/** The report every specialist ends with (as its final answer). */
export const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          severity: { type: 'string', enum: ['info', 'low', 'medium', 'high', 'critical'] },
          file: { type: 'string' },
          line: { type: 'integer' },
          evidence: { type: 'string' },
          recommendation: { type: 'string' },
        },
        required: ['title', 'severity'],
      },
    },
    filesInspected: { type: 'array', items: { type: 'string' } },
    changes: { type: 'array', items: { type: 'string' } },
    limits: { type: 'string' },
  },
  required: ['summary', 'findings', 'filesInspected'],
};

export const REPORT_CONTRACT = [
  '# Your final answer',
  'End with ONE JSON object and nothing else (no prose around it), matching:',
  '{"summary":"<2-4 sentences>","findings":[{"title":"...","severity":"info|low|medium|high|critical","file":"<project-relative path>","line":<number>,"evidence":"<short exact quote from that line or file>","recommendation":"..."}],"filesInspected":["<every file you read>"],"changes":["<files you changed, if any>"],"limits":"<what you could not check>"}',
  'Rules: every finding with a file must cite a file you actually read; `evidence` must be an exact quote from it (it is checked);',
  '`filesInspected` lists only files you read with a tool (it is checked against the tool log). Never include secrets in the report.',
].join('\n');

/** @param {string} text @param {string} file */
export function parseSpecialist(text, file) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) throw new Error(`${file}: no frontmatter`);
  /** @type {Record<string, string>} */
  const f = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-zA-Z]+):\s*(.*)$/.exec(line);
    if (kv) f[kv[1]] = kv[2].trim();
  }
  const list = (/** @type {string | undefined} */ v) => (v ? v.split(',').map((x) => x.trim()).filter(Boolean) : []);
  const s = {
    name: f.name, description: f.description ?? '', category: f.category ?? 'research',
    capabilities: list(f.capabilities), access: list(f.access), minTier: f.minTier ?? null,
    body: text.slice(m[0].length).trim(), file,
  };
  if (!s.name || !/^[a-z][a-z-]{0,40}$/.test(s.name)) throw new Error(`${file}: invalid name`);
  if (!CATEGORIES.includes(/** @type {any} */ (s.category))) throw new Error(`${file}: category must be one of ${CATEGORIES.join(', ')}`);
  const unknown = s.capabilities.filter((c) => !TOOL_DEFS[c]);
  if (unknown.length) throw new Error(`${file}: unknown capabilities ${unknown.join(', ')}`);
  if (!s.access.length || s.access.some((a) => !ACCESS.includes(a))) throw new Error(`${file}: access must list ${ACCESS.join(', ')}`);
  if (!s.access.includes('read')) throw new Error(`${file}: every specialist reads`);
  if (s.minTier && !TIERS.includes(/** @type {any} */ (s.minTier))) throw new Error(`${file}: minTier must be ${TIERS.join(', ')}`);
  // Capabilities beyond the access classes are a definition error, not silently granted.
  const needs = s.capabilities.map((c) => ({ read: 'read', write: 'modify', exec: 'execute' })[TOOL_DEFS[c].permission]);
  const beyond = s.capabilities.filter((c, i) => !s.access.includes(/** @type {string} */ (needs[i])));
  if (beyond.length) throw new Error(`${file}: capabilities ${beyond.join(', ')} exceed access ${s.access.join(', ')}`);
  return s;
}

/**
 * All specialists: the harness ones, then the founder's own (same name: the harness one wins,
 * a founder file cannot weaken security-reviewer).
 * @param {{ centralDir?: string, dirs?: string[] }} [o]
 */
export function loadSpecialists(o = {}) {
  const dirs = o.dirs ?? [HARNESS_SPECIALISTS, ...(o.centralDir ? [path.join(o.centralDir, 'specialists')] : [])];
  /** @type {Map<string, ReturnType<typeof parseSpecialist>>} */
  const out = new Map();
  /** @type {string[]} */
  const errors = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const n of readdirSync(dir).sort()) {
      if (!n.endsWith('.md')) continue;
      const f = path.join(dir, n);
      if (lstatSync(f).isSymbolicLink()) { errors.push(`${f}: symlinks are not loaded`); continue; }
      try {
        const s = parseSpecialist(readFileSync(f, 'utf8'), f);
        if (!out.has(s.name)) out.set(s.name, s);
      } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
    }
  }
  return { specialists: out, errors };
}

/**
 * The specialist's final report, parsed and checked against REPORT_SCHEMA. Accepts the JSON
 * alone or in one fenced block.
 * @param {string} text @returns {{ report: any, problems: string[] }}
 */
export function parseReport(text) {
  const raw = String(text ?? '').trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(raw);
  const candidate = fenced ? fenced[1] : raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
  let report;
  try { report = JSON.parse(candidate); } catch { return { report: null, problems: ['the final answer is not the JSON report'] }; }
  /** @type {string[]} */
  const problems = [];
  if (!report || typeof report !== 'object') return { report: null, problems: ['the report is not an object'] };
  if (typeof report.summary !== 'string' || !report.summary.trim()) problems.push('summary missing');
  if (!Array.isArray(report.findings)) problems.push('findings must be a list');
  if (!Array.isArray(report.filesInspected)) problems.push('filesInspected must be a list');
  for (const [i, f] of (Array.isArray(report.findings) ? report.findings : []).entries()) {
    if (!f || typeof f.title !== 'string' || !['info', 'low', 'medium', 'high', 'critical'].includes(f.severity)) problems.push(`finding ${i + 1}: title and severity required`);
    if (f?.line !== undefined && !Number.isInteger(f.line)) problems.push(`finding ${i + 1}: line must be an integer`);
  }
  return { report, problems };
}
