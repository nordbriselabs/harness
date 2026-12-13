#!/usr/bin/env node
// @ts-check
// Filtered GitHub reads: the only way agents may read issue/PR/comment text.
// Text from anyone except the founder and the bot is dropped (prompt-injection layer 1).
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ALLOWED_AUTHORS = ['Waschndolos', 'nordbrise-agent'];
const DEPENDABOT = 'dependabot[bot]';
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

const USAGE = `usage: gh-read.mjs <kind> [args]
  issues [--label L] [--state S] [--milestone N]
  issue <n> | comments <n> | pulls | pull <n>
  reviews <n> | review-comments <n> | reactions <n>`;

/** @param {any} v */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @param {string} a @param {string} b */
const sameLogin = (a, b) => a.toLowerCase() === b.toLowerCase();

/** @param {any} item @param {string} kind */
function project(item, kind) {
  const user = { login: item.user.login };
  if (kind === 'reactions') return { content: item.content, user, created_at: item.created_at };
  const out = {
    number: item.number,
    title: item.title,
    body: item.body,
    user,
    labels: Array.isArray(item.labels) ? item.labels.map((/** @type {any} */ l) => (typeof l === 'string' ? l : l?.name)) : item.labels,
    state: item.state,
    created_at: item.created_at,
    updated_at: item.updated_at,
    html_url: item.html_url,
  };
  if (isObject(item.head)) out.head = { sha: item.head.sha, ref: item.head.ref };
  if (item.milestone !== undefined) out.milestone = isObject(item.milestone) ? { number: item.milestone.number } : null;
  return out;
}

/**
 * Keep only items by allowed authors, reduced to a fixed field set.
 * @param {any[]} items @param {string} kind
 * @returns {any[]}
 */
export function filterItems(items, kind) {
  const isPull = kind === 'pulls' || kind === 'pull';
  const result = [];
  for (const item of items) {
    const login = isObject(item) && isObject(item.user) ? item.user.login : undefined;
    if (typeof login !== 'string') continue;
    if (ALLOWED_AUTHORS.some((a) => sameLogin(a, login))) {
      result.push(project(item, kind));
    } else if (isPull && sameLogin(login, DEPENDABOT)) {
      result.push({ ...project(item, kind), body: null });
    }
  }
  return result;
}

/**
 * Fetch every page. Any failure rejects; a partial result is never returned.
 * @param {string} endpoint @param {{ghJson: (endpoint: string) => any}} deps
 * @returns {Promise<any[]>}
 */
export async function fetchAll(endpoint, { ghJson }) {
  const sep = endpoint.includes('?') ? '&' : '?';
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await ghJson(`${endpoint}${sep}per_page=${PAGE_SIZE}&page=${page}`);
    if (!Array.isArray(data)) throw new Error(`expected an array from ${endpoint}, page ${page}`);
    all.push(...data);
    if (data.length < PAGE_SIZE) return all;
  }
  throw new Error(`more than ${MAX_PAGES} pages for ${endpoint}`);
}

/** @param {string} url @returns {string|null} */
export function parseRemote(url) {
  const m = /[/:]([^/:]+)\/([^/:]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** @param {string} endpoint */
function ghJson(endpoint) {
  return JSON.parse(execFileSync('gh', ['api', endpoint], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
}

function originRepo() {
  try {
    return parseRemote(execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch {
    return null;
  }
}

/** @type {Record<string, (n: number) => string>} */
const NUMBERED = {
  issue: (n) => `issues/${n}`,
  pull: (n) => `pulls/${n}`,
  comments: (n) => `issues/${n}/comments`,
  reviews: (n) => `pulls/${n}/reviews`,
  'review-comments': (n) => `pulls/${n}/comments`,
  reactions: (n) => `issues/${n}/reactions`,
};

/** @param {string[]} args @returns {string|null} query string or null on bad usage */
function issuesQuery(args) {
  /** @type {Record<string, string>} */
  const opts = { state: 'open' };
  const flags = { '--label': 'labels', '--state': 'state', '--milestone': 'milestone' };
  for (let i = 0; i < args.length; i += 2) {
    const key = /** @type {Record<string,string>} */ (flags)[args[i]];
    const val = args[i + 1];
    if (!key || val === undefined || val === '') return null;
    if (key === 'milestone' && !/^(\d+|\*|none)$/.test(val)) return null;
    opts[key] = val;
  }
  return Object.entries(opts).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}

/**
 * @param {string[]} argv
 * @param {{ghJson?: (e: string) => any, remote?: () => string|null}} [deps]
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
export async function main(argv, deps = {}) {
  const read = deps.ghJson ?? ghJson;
  const bad = () => ({ code: 2, stdout: '', stderr: `${USAGE}\n` });
  const [kind, ...rest] = argv;
  /** @type {string} */
  let path;
  if (kind === 'issues') {
    const q = issuesQuery(rest);
    if (q === null) return bad();
    path = `issues?${q}`;
  } else if (kind === 'pulls') {
    if (rest.length) return bad();
    path = 'pulls?state=open';
  } else if (kind in NUMBERED && Object.hasOwn(NUMBERED, kind)) {
    if (rest.length !== 1 || !/^[1-9]\d*$/.test(rest[0])) return bad();
    path = NUMBERED[kind](Number(rest[0]));
  } else {
    return bad();
  }

  const repo = (deps.remote ?? originRepo)();
  if (!repo) return { code: 1, stdout: '', stderr: 'gh-read: cannot determine repo from git remote origin\n' };
  const endpoint = `repos/${repo}/${path}`;
  try {
    if (kind === 'issue' || kind === 'pull') {
      const data = await read(endpoint);
      if (!isObject(data)) throw new Error(`expected an object from ${endpoint}`);
      return { code: 0, stdout: `${JSON.stringify(filterItems([data], kind)[0] ?? null, null, 2)}\n`, stderr: '' };
    }
    let items = await fetchAll(endpoint, { ghJson: read });
    if (kind === 'issues') items = items.filter((i) => !(isObject(i) && 'pull_request' in i));
    return { code: 0, stdout: `${JSON.stringify(filterItems(items, kind), null, 2)}\n`, stderr: '' };
  } catch (err) {
    return { code: 1, stdout: '', stderr: `gh-read: ${err instanceof Error ? err.message : String(err)}\n` };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const r = await main(process.argv.slice(2));
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code;
}
