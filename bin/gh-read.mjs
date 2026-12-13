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
  reviews <n> | review-comments <n> | reactions <n> | comment-reactions <comment-id>`;

/** @param {any} v */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @param {string} a @param {string} b */
const sameLogin = (a, b) => a.toLowerCase() === b.toLowerCase();

/** @param {string} field @param {any} v */
function strOrNull(field, v) {
  if (v !== undefined && v !== null && typeof v !== 'string') throw new Error(`unexpected type for ${field}`);
  return v;
}

/** @param {any} labels */
function projectLabels(labels) {
  if (labels === undefined) return undefined;
  if (!Array.isArray(labels)) throw new Error('unexpected type for labels');
  return labels.map((/** @type {any} */ l) => {
    if (typeof l === 'string') return l;
    if (isObject(l) && typeof l.name === 'string') return l.name;
    throw new Error('unexpected type for label name');
  });
}

/** @param {any} item @param {string} kind */
function project(item, kind) {
  const user = { login: item.user.login };
  if (kind === 'reactions' || kind === 'comment-reactions') {
    return { content: strOrNull('content', item.content), user, created_at: strOrNull('created_at', item.created_at) };
  }
  if (item.number !== undefined && !Number.isInteger(item.number)) throw new Error('unexpected type for number');
  const out = {
    number: item.number,
    title: strOrNull('title', item.title),
    body: strOrNull('body', item.body),
    user,
    labels: projectLabels(item.labels),
    state: strOrNull('state', item.state),
    created_at: strOrNull('created_at', item.created_at),
    updated_at: strOrNull('updated_at', item.updated_at),
    html_url: strOrNull('html_url', item.html_url),
  };
  if (kind === 'comments') {
    // Comment ids let callers read the reactions on one comment (comment-reactions).
    if (!Number.isInteger(item.id)) throw new Error('unexpected type for id');
    out.id = item.id;
  }
  if (item.head !== undefined) {
    if (!isObject(item.head) || typeof item.head.sha !== 'string' || typeof item.head.ref !== 'string') throw new Error('unexpected type for head');
    out.head = { sha: item.head.sha, ref: item.head.ref };
  }
  if (kind === 'pull' || kind === 'pulls') {
    // In the merge queue / auto-merge armed: a structural fact set by enqueue.mjs, not text anyone can write.
    if (item.auto_merge !== null && !isObject(item.auto_merge)) throw new Error('unexpected type for auto_merge');
    out.queued = item.auto_merge !== null;
  }
  if (kind === 'pull') {
    // A merge conflict with the base branch: structural, computed by GitHub (only the single PR has it).
    const state = item.mergeable_state ?? null;
    if (state !== null && typeof state !== 'string') throw new Error('unexpected type for mergeable_state');
    out.conflicts = state === 'dirty';
  }
  if (item.milestone !== undefined) {
    if (item.milestone === null) out.milestone = null;
    else if (isObject(item.milestone) && Number.isInteger(item.milestone.number)) out.milestone = { number: item.milestone.number };
    else throw new Error('unexpected type for milestone');
  }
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
export function ghJson(endpoint) {
  // Never surface response content: only the endpoint and exit status leave this function.
  let raw;
  try {
    raw = execFileSync('gh', ['api', endpoint], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    const status = /** @type {any} */ (err)?.status;
    throw new Error(`gh api ${endpoint} failed (exit ${typeof status === 'number' ? status : 'unknown'})`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`invalid JSON from ${endpoint}`);
  }
}

export function originRepo() {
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
  'comment-reactions': (n) => `issues/comments/${n}/reactions`,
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
