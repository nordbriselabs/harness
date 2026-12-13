#!/usr/bin/env node
/**
 * Diff checks behind the reusable `guardrails` workflow. Run from the project checkout:
 *
 *   BASE_SHA=<sha> [MIGRATIONS_PATH=<dir>] node <harness>/scripts/check-diff.mjs
 *
 * Violations name the file and the rule only. Matched text is never printed, so a leaked
 * secret does not end up in the CI log.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isRulePath } from '../hooks/rule-paths.mjs';
import { checkProjectClaudeMd } from './check-size.mjs';

const JS_FILE = /\.[cm]?[jt]sx?$/;
const GO_TEST_FILE = /_test\.go$/;
const TEST_FILE = /(\.test\.[^/]+|_test\.go)$/;

// Secret patterns apply to every file. `sk-` needs 20+ key characters and must not be glued
// to a word or hyphen before it, so "task-management-..." or "disk-usage-..." do not match.
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /(?<![\w-])sk-[A-Za-z0-9_-]{20,}/,
];

const ADDED_LINE_RULES = [
  { files: GO_TEST_FILE, pattern: /\bt\.Skip(Now|f)?\(/, rule: 'skipped Go test (t.Skip)' },
  { files: JS_FILE, pattern: /\.skip\(|\bx(it|describe|test)\(/, rule: 'skipped test (.skip / xit)' },
  { files: JS_FILE, pattern: /eslint-disable/, rule: 'eslint-disable' },
  { files: JS_FILE, pattern: /@ts-(ignore|nocheck)/, rule: '@ts-ignore / @ts-nocheck' },
];

/** @param {string} text @returns {{status: string, path: string, oldPath?: string}[]} */
export function parseNameStatus(text) {
  return text
    .split('\n')
    .filter(Boolean)
    .map((row) => {
      const [status, a, b] = row.split('\t');
      return b === undefined ? { status, path: a } : { status, oldPath: a, path: b };
    });
}

/** Added lines of a unified diff, only from hunks (never from `+++` headers). */
export function parseAddedLines(diff) {
  const lines = [];
  let file = '';
  let inHunk = false;
  for (const row of diff.split('\n')) {
    if (row.startsWith('diff --git ')) {
      file = '';
      inHunk = false;
    } else if (!inHunk && row.startsWith('+++ ')) {
      file = row.slice(4).replace(/^b\//, '');
    } else if (row.startsWith('@@')) {
      inHunk = true;
    } else if (inHunk && row.startsWith('+')) {
      lines.push({ file, line: row.slice(1) });
    }
  }
  return lines;
}

/** @param {{path: string, oldPath?: string}[]} changes */
export function touchesRulePaths(changes) {
  return changes.some((c) => isRulePath(c.path) || (c.oldPath !== undefined && isRulePath(c.oldPath)));
}

/**
 * @param {{base: string, migrationsPath?: string}} opts
 * @param {{nameStatus: (base: string) => string, diff: (base: string) => string,
 *          exists?: (f: string) => boolean, claudeMdOk: (f: string) => boolean}} deps
 * @returns {string[]} violations
 */
export function checkDiff({ base, migrationsPath }, deps) {
  const violations = [];
  const changes = parseNameStatus(deps.nameStatus(base));
  const migDir = migrationsPath ? migrationsPath.replace(/\/*$/, '/') : null;

  for (const c of changes) {
    const kind = c.status[0];
    const before = c.oldPath ?? c.path; // path on the base, for M, D and R
    if (migDir && (kind === 'M' || kind === 'D' || kind === 'R' || kind === 'T') && before.startsWith(migDir)) {
      violations.push(`${before}: migration that exists on the base was changed, renamed or deleted (add a new one)`);
    }
    const testGone = (kind === 'D' && TEST_FILE.test(c.path)) || (kind === 'R' && TEST_FILE.test(before) && !TEST_FILE.test(c.path));
    if (testGone) violations.push(`${before}: test file deleted`);
    if (kind !== 'D' && c.path === 'CLAUDE.md' && !deps.claudeMdOk(c.path)) {
      violations.push(`${c.path}: project CLAUDE.md is longer than 80 lines`);
    }
  }

  for (const { file, line } of parseAddedLines(deps.diff(base))) {
    for (const r of ADDED_LINE_RULES) {
      if (r.files.test(file) && r.pattern.test(line)) violations.push(`${file}: adds ${r.rule}`);
    }
    if (SECRET_PATTERNS.some((p) => p.test(line))) violations.push(`${file}: adds a secret or private key`);
  }
  return [...new Set(violations)];
}

const git = (args) =>
  execFileSync('git', ['-c', 'core.quotepath=false', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

const gitDeps = {
  nameStatus: (base) => git(['diff', '--name-status', '-M', `${base}...HEAD`]),
  diff: (base) => git(['diff', '-U0', '--no-color', '-M', `${base}...HEAD`]),
  exists: existsSync,
  claudeMdOk: checkProjectClaudeMd,
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const base = process.env.BASE_SHA;
  if (!base) {
    console.error('guardrails: BASE_SHA is not set');
    process.exit(2);
  }
  const migrationsPath = process.env.MIGRATIONS_PATH || undefined;
  const changes = parseNameStatus(gitDeps.nameStatus(base));
  const touches = touchesRulePaths(changes);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `touches-rule-paths=${touches}\n`);

  const violations = checkDiff({ base, migrationsPath }, gitDeps);
  if (violations.length > 0) {
    console.error(`guardrails: ${violations.length} violation(s):\n- ${violations.join('\n- ')}`);
    process.exit(1);
  }
  console.log(`guardrails: ok (${changes.length} changed files, touches-rule-paths=${touches})`);
}
