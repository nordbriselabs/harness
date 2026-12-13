#!/usr/bin/env node
// @ts-check
// Brings the vendored harness in a project up to date: fetches the harness repo, and if it moved,
// installs it on a branch and opens a PR that the founder reviews and merges. Run from the project
// root: `node .claude/harness/bin/sync.mjs` (no arguments).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ghJson, originRepo } from './gh-read.mjs';

/** The only source. Tests override it through `deps`; there is no env or CLI override. */
export const SOURCE_URL = 'https://github.com/nordbriselabs/harness';
const WEB_URL = 'https://github.com/nordbriselabs/harness';
const TRAILERS = 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_01DFAgDf7rVb3BnCuqpJhbEX';
const SHA = /^[0-9a-f]{40}$/;
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/**
 * Runs a program; on failure throws a generic error (command and exit status, never its output).
 * @param {string} cmd @param {string[]} args @param {string} [cwd]
 */
function run(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
  } catch (err) {
    const status = /** @type {any} */ (err)?.status;
    throw new Error(`${cmd} ${args[0]} failed (exit ${typeof status === 'number' ? status : 'unknown'})`);
  }
}

/** @param {string} repo @param {string} branch @param {string} oldSha @param {string} newSha */
function prBody(repo, branch, oldSha, newSha) {
  const link = oldSha ? `${WEB_URL}/compare/${oldSha}...${newSha}` : `${WEB_URL}/commit/${newSha}`;
  return [
    `Dieser PR aktualisiert das Harness in diesem Projekt auf \`${newSha.slice(0, 7)}\`${oldSha ? ` (vorher \`${oldSha.slice(0, 7)}\`)` : ''}.`,
    '',
    `Änderungen im Harness: ${link}`,
    '',
    'Der PR ändert nur Dateien unter `.claude/` (Agents, Skills, Hooks, Werkzeuge, `regeln.md`, `VERSION`, `MANIFEST`).',
    'Das sind Regel-Dateien, deshalb prüfst und mergst du ihn selbst. Der Autopilot merged ihn nicht.',
    '',
    `Erstellt von \`sync.mjs\` aus \`${repo}\` auf dem Branch \`${branch}\`.`,
  ].join('\n');
}

/**
 * @param {string[]} argv
 * @param {{sourceUrl?: string, remote?: () => string|null, cwd?: string, tmpRoot?: string}} [deps]
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
export async function main(argv, deps = {}) {
  if (argv.length) return { code: 2, stdout: '', stderr: 'usage: sync.mjs (no arguments)\n' };
  const scratch = mkdtempSync(path.join(deps.tmpRoot ?? tmpdir(), 'harness-sync-'));
  /** @type {string | null} */ let original = null;
  /** @type {string | null} */ let created = null;
  let projectDir = deps.cwd ?? process.cwd();
  try {
    const repo = (deps.remote ?? originRepo)();
    if (!repo) throw new Error('cannot determine repo from git remote origin');
    projectDir = run('git', ['rev-parse', '--show-toplevel'], projectDir);
    if (run('git', ['status', '--porcelain'], projectDir) !== '') throw new Error('working tree not clean');

    const source = path.join(scratch, 'source');
    run('git', ['clone', '--depth', '1', deps.sourceUrl ?? SOURCE_URL, source]);
    const newSha = run('git', ['rev-parse', 'HEAD'], source);
    if (!SHA.test(newSha)) throw new Error('unexpected commit id from the harness repo');
    const versionFile = path.join(projectDir, '.claude/harness/VERSION');
    const oldSha = existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : '';
    if (oldSha === newSha) return { code: 0, stdout: 'up to date\n', stderr: '' };

    const branch = `claude/harness-sync-${newSha.slice(0, 7)}`;
    const refs = ghJson(`repos/${repo}/git/matching-refs/heads/${branch}`);
    if (!Array.isArray(refs)) throw new Error('unexpected response for the sync branch lookup');
    if (refs.some((r) => r?.ref === `refs/heads/${branch}`)) return { code: 0, stdout: 'pending\n', stderr: '' };

    const repoInfo = ghJson(`repos/${repo}`);
    const base = repoInfo?.default_branch;
    if (typeof base !== 'string' || !BRANCH_NAME.test(base)) throw new Error('unexpected default branch');

    const head = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], projectDir);
    original = head === 'HEAD' ? run('git', ['rev-parse', 'HEAD'], projectDir) : head;
    run('git', ['fetch', 'origin', base], projectDir);
    created = branch;
    run('git', ['checkout', '--no-track', '-b', branch, `origin/${base}`], projectDir);
    const { install } = await import(pathToFileURL(path.join(source, 'bin/install.mjs')).href);
    install({ harnessDir: source, projectDir, version: newSha });
    run('git', ['add', '-A', '--', '.claude'], projectDir);
    const messageFile = path.join(scratch, 'commit-message');
    writeFileSync(messageFile, `chore: update harness to ${newSha.slice(0, 7)}\n\n${TRAILERS}\n`);
    run('git', ['commit', '-q', '-F', messageFile], projectDir);
    run('git', ['push', '-u', 'origin', branch], projectDir);
    const pr = JSON.parse(run('gh', ['api', `repos/${repo}/pulls`,
      '-f', `title=Harness-Update ${newSha.slice(0, 7)}`, '-f', `head=${branch}`, '-f', `base=${base}`,
      '-f', `body=${prBody(repo, branch, oldSha, newSha)}`]));
    if (!Number.isInteger(pr?.number)) throw new Error('unexpected response when opening the PR');
    created = null;
    return { code: 0, stdout: `opened #${pr.number}\n`, stderr: '' };
  } catch (err) {
    return { code: 1, stdout: '', stderr: `sync: ${err instanceof Error ? err.message : String(err)}\n` };
  } finally {
    if (original !== null) {
      try {
        if (created !== null) {
          // Failure after the branch was created: drop what this run changed (the tree was clean before).
          run('git', ['reset', '--hard', '-q'], projectDir);
          run('git', ['clean', '-fdq', '--', '.claude'], projectDir);
        }
        run('git', ['checkout', '-q', original], projectDir);
        if (created !== null) run('git', ['branch', '-D', created], projectDir);
      } catch { /* the error that got us here is already reported */ }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const r = await main(process.argv.slice(2));
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code;
}
