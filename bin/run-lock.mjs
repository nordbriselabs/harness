#!/usr/bin/env node
// @ts-check
// Run lock for /orchestrate on the status issue "Autopilot". Run from the project root:
//   node .claude/harness/bin/run-lock.mjs acquire   exit 0 "acquired #N", 3 "stopped", 4 "held", 1 error
//   node .claude/harness/bin/run-lock.mjs release   exit 0 (also when the label is already gone), 1 error
// acquire also creates the status issue and the harness labels when they are missing.
// The lock time is the created_at of the newest bot comment starting with LOCK_MARKER; the issue
// events API is deliberately not used. Errors never echo response content.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fetchAll, ghJson, originRepo } from './gh-read.mjs';

const BOT = 'nordbrise-agent';
const STATUS_TITLE = 'Autopilot';
const RUNNING = 'autopilot-running';
const STOP = 'autopilot-stop';
const LOCK_MARKER = '<!-- autopilot-lock: ';
const STALE_MS = 3 * 60 * 60 * 1000;
const USAGE = 'usage: run-lock.mjs acquire|release';

/** Labels every project needs (the `from:<repo>` pattern lives in the harness repo only). */
export const REQUIRED_LABELS = Object.freeze([
  'idea', 'milestone-proposal', 'on-hold', STOP, RUNNING, 'prio', 'feature', 'bug', 'chore',
]);
/** @type {Record<string, string>} */
const LABEL_COLORS = {
  idea: 'c5def5', 'milestone-proposal': '5319e7', 'on-hold': 'fbca04', [STOP]: 'b60205', [RUNNING]: '0e8a16',
  prio: 'd93f0b', feature: 'a2eeef', bug: 'd73a4a', chore: 'ededed',
};
const ISSUE_BODY = [
  'Statusseite des Autopiloten. Jeder Lauf schreibt hier einen kurzen Bericht als Kommentar.',
  '',
  `Setze das Label \`${STOP}\`, um alle Läufe anzuhalten. Entferne es, damit sie wieder laufen.`,
  `Das Label \`${RUNNING}\` zeigt einen laufenden Lauf an; es verfällt nach 3 Stunden von selbst.`,
].join('\n');

/** @param {any} v */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @param {string} a @param {string} b */
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/**
 * @param {{labels: string[], lockSetAt: string | null, now: string}} input
 * @returns {'free' | 'held' | 'stale'} stale: the lock is older than 3 hours, or its time is unknown
 */
export function lockState({ labels, lockSetAt, now }) {
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) throw new Error('invalid now');
  if (!labels.some((l) => same(l, RUNNING))) return 'free';
  const setMs = lockSetAt === null ? NaN : Date.parse(lockSetAt);
  if (Number.isNaN(setMs)) return 'stale';
  return nowMs - setMs > STALE_MS ? 'stale' : 'held';
}

/** @param {any} labels @returns {string[]} */
function labelNames(labels) {
  if (!Array.isArray(labels)) throw new Error('unexpected type for labels');
  return labels.map((l) => {
    if (isObject(l) && typeof l.name === 'string') return l.name;
    throw new Error('unexpected type for label name');
  });
}

/**
 * Runs `gh api -X <method> <endpoint> -f k=v …`. Throws a generic error (never the output).
 * @param {string} method @param {string} endpoint @param {[string, string][]} [fields]
 */
function ghWrite(method, endpoint, fields = []) {
  let raw;
  try {
    raw = execFileSync('gh', ['api', '-X', method, endpoint, ...fields.flatMap(([k, v]) => ['-f', `${k}=${v}`])],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    const status = /** @type {any} */ (err)?.status;
    throw new Error(`gh api ${method} ${endpoint} failed (exit ${typeof status === 'number' ? status : 'unknown'})`);
  }
  if (raw.trim() === '') return null;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`invalid JSON from ${method} ${endpoint}`);
  }
}

/**
 * @typedef {{ghJson: (e: string) => any, ghWrite: (m: string, e: string, f?: [string, string][]) => any}} Gh
 */

/** The oldest open issue titled exactly "Autopilot" created by the bot, or null. @param {string} base @param {Gh} gh */
async function findStatusIssue(base, gh) {
  const items = await fetchAll(`${base}/issues?state=open&creator=${BOT}`, { ghJson: gh.ghJson });
  /** @type {{number: number, labels: string[]} | null} */
  let found = null;
  for (const item of items) {
    if (!isObject(item)) throw new Error('unexpected issue entry');
    if (item.pull_request !== undefined || item.title !== STATUS_TITLE) continue;
    if (!isObject(item.user) || typeof item.user.login !== 'string' || !same(item.user.login, BOT)) continue;
    if (!Number.isInteger(item.number)) throw new Error('unexpected issue number');
    if (found === null || item.number < found.number) found = { number: item.number, labels: labelNames(item.labels) };
  }
  return found;
}

/** @param {string} base @param {Gh} gh */
async function createStatusIssue(base, gh) {
  const created = await gh.ghWrite('POST', `${base}/issues`, [['title', STATUS_TITLE], ['body', ISSUE_BODY]]);
  if (!isObject(created) || !Number.isInteger(created.number)) throw new Error('unexpected response when creating the status issue');
  if (!isObject(created.user) || typeof created.user.login !== 'string' || !same(created.user.login, BOT)) {
    throw new Error(`status issue was not created by ${BOT}; check the gh login`);
  }
  return { number: /** @type {number} */ (created.number), labels: [] };
}

/** @param {string} base @param {Gh} gh */
async function ensureLabels(base, gh) {
  const existing = labelNames(await fetchAll(`${base}/labels`, { ghJson: gh.ghJson }));
  for (const name of REQUIRED_LABELS) {
    if (existing.some((l) => same(l, name))) continue;
    await gh.ghWrite('POST', `${base}/labels`, [['name', name], ['color', LABEL_COLORS[name]]]);
  }
}

/** created_at of the newest bot comment that starts with the lock marker, or null. @param {string} base @param {number} n @param {Gh} gh */
async function lockSetAt(base, n, gh) {
  const comments = await fetchAll(`${base}/issues/${n}/comments`, { ghJson: gh.ghJson });
  /** @type {string | null} */
  let newest = null;
  for (const c of comments) {
    if (!isObject(c) || !isObject(c.user) || typeof c.user.login !== 'string') throw new Error('unexpected comment entry');
    if (!same(c.user.login, BOT)) continue;
    if ((c.body !== null && typeof c.body !== 'string') || typeof c.created_at !== 'string') throw new Error('unexpected comment entry');
    if (!c.body?.startsWith(LOCK_MARKER)) continue;
    if (newest === null || Date.parse(c.created_at) > Date.parse(newest)) newest = c.created_at;
  }
  return newest;
}

/**
 * @param {string[]} argv
 * @param {{ghJson?: Gh['ghJson'], ghWrite?: Gh['ghWrite'], remote?: () => string|null, now?: () => string}} [deps]
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
export async function main(argv, deps = {}) {
  const [cmd, ...extra] = argv;
  if (extra.length || (cmd !== 'acquire' && cmd !== 'release')) return { code: 2, stdout: '', stderr: `${USAGE}\n` };
  const repo = (deps.remote ?? originRepo)();
  if (!repo) return { code: 1, stdout: '', stderr: 'run-lock: cannot determine repo from git remote origin\n' };
  const base = `repos/${repo}`;
  /** @type {Gh} */
  const gh = { ghJson: deps.ghJson ?? ghJson, ghWrite: deps.ghWrite ?? ghWrite };
  try {
    if (cmd === 'release') {
      const issue = await findStatusIssue(base, gh);
      const label = issue?.labels.find((l) => same(l, RUNNING));
      if (issue && label) await gh.ghWrite('DELETE', `${base}/issues/${issue.number}/labels/${encodeURIComponent(label)}`);
      return { code: 0, stdout: 'released\n', stderr: '' };
    }
    const issue = (await findStatusIssue(base, gh)) ?? (await createStatusIssue(base, gh));
    await ensureLabels(base, gh);
    if (issue.labels.some((l) => same(l, STOP))) return { code: 3, stdout: 'stopped\n', stderr: '' };
    const now = (deps.now ?? (() => new Date().toISOString()))();
    const state = lockState({ labels: issue.labels, lockSetAt: await lockSetAt(base, issue.number, gh), now });
    if (state === 'held') return { code: 4, stdout: 'held\n', stderr: '' };
    await gh.ghWrite('POST', `${base}/issues/${issue.number}/labels`, [['labels[]', RUNNING]]);
    const iso = new Date(now).toISOString();
    await gh.ghWrite('POST', `${base}/issues/${issue.number}/comments`, [['body', `${LOCK_MARKER}${iso} -->\nAutopilot-Lauf gestartet.`]]);
    return { code: 0, stdout: `acquired #${issue.number}\n`, stderr: '' };
  } catch (err) {
    return { code: 1, stdout: '', stderr: `run-lock: ${err instanceof Error ? err.message : String(err)}\n` };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const r = await main(process.argv.slice(2));
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code;
}
