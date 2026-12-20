#!/usr/bin/env node
// @ts-check
/**
 * NORDbrise runner: connects outbound to the manager and runs jobs. Two kinds:
 *   sandbox  next to the manager on the server; runs specialist commands in bubblewrap
 *   local    on the user's own computer; runs Claude CLI / Codex CLI for cloud tasks of kind C
 *
 *   node bin/runner.mjs register --url https://nb.example.org --runner rn_… --token … [--state DIR]
 *   node bin/runner.mjs projects-root /srv/nordbrise/projects     (sandbox: the only place it runs in)
 *   node bin/runner.mjs toolchain /opt/node22                       (sandbox: extra read-only tool dir)
 *   node bin/runner.mjs allow-repo owner/name /home/me/code/name    (local: a repository it may work on)
 *   node bin/runner.mjs run [--once]
 *   node bin/runner.mjs self-test
 *   node bin/runner.mjs status
 *
 * State (runner.json, runner-key.pem, both 0600) lives in --state, $NORDBRISE_RUNNER_DIR or
 * ~/.nordbrise-runner. The private key never leaves this directory.
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import path from 'node:path';
import { createRunnerClient, handleJob, loadState, registerRunner, saveState } from '../lib/runner/client.mjs';
import { sandboxAvailable } from '../lib/runner/sandbox.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
/** @param {string} name */
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const stateDir = path.resolve(opt('state') ?? process.env.NORDBRISE_RUNNER_DIR ?? path.join(homedir(), '.nordbrise-runner'));
/** @param {string} m */
const die = (m) => { process.stderr.write(`runner: ${m}\n`); process.exit(1); };
/** @param {string} p */
const realDir = (p) => { if (!p || !existsSync(p) || !statSync(p).isDirectory()) die(`${p} is not a directory`); return realpathSync(p); };

async function main() {
  if (cmd === 'register') {
    const url = opt('url'); const runnerId = opt('runner'); const token = opt('token');
    if (!url || !runnerId || !token) die('register needs --url, --runner and --token (from the Control Center)');
    const sb = sandboxAvailable();
    const r = await registerRunner({ url: /** @type {string} */ (url), runnerId: /** @type {string} */ (runnerId), token: /** @type {string} */ (token), dir: stateDir, info: { platform: platform(), version: process.version, sandbox: sb.ok ? 'bwrap' : 'none' } });
    process.stdout.write(`registered ${r.runnerId} (${r.kind}); state in ${stateDir}\n`);
    if (r.kind === 'sandbox' && !sb.ok) process.stdout.write(`warning: ${sb.reason}. This runner will refuse every command until bwrap works.\n`);
    return;
  }
  if (cmd === 'self-test') {
    const sb = sandboxAvailable();
    process.stdout.write(`sandbox (bwrap): ${sb.ok ? 'ok' : `NOT available: ${sb.reason}`}\n`);
    process.exit(sb.ok ? 0 : 1);
  }
  const st = loadState(stateDir);
  if (cmd === 'projects-root') {
    if (st.kind !== 'sandbox') die('only a sandbox runner has a projects root');
    st.projectsRoot = realDir(argv[1]);
    saveState(stateDir, st);
    process.stdout.write(`projects root: ${st.projectsRoot}\n`);
    return;
  }
  if (cmd === 'toolchain') {
    if (st.kind !== 'sandbox') die('only a sandbox runner has toolchains');
    const d = realDir(argv[1]);
    st.toolchains = [...new Set([...(st.toolchains ?? []), d])];
    saveState(stateDir, st);
    process.stdout.write(`toolchains: ${st.toolchains.join(', ')}\n`);
    return;
  }
  if (cmd === 'allow-repo') {
    if (st.kind !== 'local') die('only a local runner works on repositories');
    const repo = argv[1];
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo))) die('allow-repo owner/name <dir>');
    const d = realDir(argv[2]);
    if (!existsSync(path.join(d, '.git'))) die(`${d} is not a git checkout`);
    st.repos = { ...(st.repos ?? {}), [repo]: d };
    saveState(stateDir, st);
    process.stdout.write(`allowed: ${repo} → ${d}\n`);
    return;
  }
  if (cmd === 'status') {
    process.stdout.write(`${JSON.stringify({ url: st.url, runnerId: st.runnerId, kind: st.kind, projectsRoot: st.projectsRoot, toolchains: st.toolchains, repos: st.repos }, null, 2)}\n`);
    return;
  }
  if (cmd === 'run') {
    if (st.kind === 'sandbox') {
      const sb = sandboxAvailable();
      if (!sb.ok) die(`${sb.reason}; a sandbox runner never runs commands without it`);
      if (!st.projectsRoot) die('set the projects root first: node bin/runner.mjs projects-root <dir>');
    }
    const client = createRunnerClient(st);
    const once = argv.includes('--once');
    let stop = false;
    process.on('SIGTERM', () => { stop = true; });
    process.on('SIGINT', () => { stop = true; });
    let backoff = 1000;
    process.stdout.write(`runner ${st.runnerId} (${st.kind}) connected to ${st.url}\n`);
    while (!stop) {
      try {
        const job = await client.next(once ? 1000 : 20_000);
        backoff = 1000;
        if (job) {
          process.stdout.write(`job ${job.id} (${job.kind}, project ${job.projectId})\n`);
          const r = await handleJob(client, st, job);
          process.stdout.write(`job ${job.id}: ${r.ok ? 'ok' : `failed: ${r.error ?? 'exit ' + r.exitCode}`}\n`);
        }
        if (once) break;
      } catch (e) {
        process.stderr.write(`runner: ${e instanceof Error ? e.message : e}; retry in ${backoff / 1000}s\n`);
        if (/** @type {any} */ (e).status === 403) die('the manager refused this runner (revoked?)');
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 60_000);
        if (once) break;
      }
    }
    return;
  }
  die('commands: register, projects-root, toolchain, allow-repo, run, self-test, status');
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
