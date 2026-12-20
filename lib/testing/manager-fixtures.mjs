// Fixtures for the Central AI Manager tests (not vendored: lib/testing/ is skipped by install.mjs).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRepository } from '../manager/repository.mjs';

/** A fresh world: a HOME, a central directory, an env and a repository. */
export function world(opts = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'nbm-')));
  const home = path.join(root, 'home');
  mkdirSync(home);
  const central = path.join(home, '.nordbrise-harness', 'central');
  const env = { HOME: home, PATH: process.env.PATH, NORDBRISE_MANAGER_DIR: central, ...(opts.env ?? {}) };
  let t = opts.start ?? Date.parse('2026-12-20T10:00:00Z');
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const repo = openRepository(central, { now: opts.realClock ? Date.now : clock.now });
  return { root, home, central, env, repo, clock };
}

/**
 * A project directory with files ({ 'src/a.js': '...' }). With git: a real repository on a
 * claude/ branch (the guard allows git only there).
 */
export function makeProject(w, name, files, opts = {}) {
  const dir = path.join(w.root, 'projects', name);
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  if (opts.git) {
    const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    git('switch', '-q', '-c', 'claude/1-demo');
  }
  return realpathSync(dir);
}

/** Guard deps for a project in tests (no network lookups). */
export const guardDepsFor = (dir, home) => ({ env: { HOME: home, HARNESS_AUTONOMOUS: '1' }, projectDir: dir, currentBranch: () => 'claude/1-demo', repo: () => 'o/r' });
