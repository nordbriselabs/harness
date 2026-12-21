// @ts-check
// Supply chain and secret scope of the GitHub Actions workflows (templates for project repositories
// and the harness's own), plus the patch hand-over steps run for real against planted input.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tplDir = path.join(root, 'deploy', 'workflow-templates');
const templates = readdirSync(tplDir).filter((f) => /^nordbrise-.*\.yml$/.test(f));
const own = readdirSync(path.join(root, '.github', 'workflows')).map((f) => path.join('.github', 'workflows', f));
const files = [...templates.map((f) => path.join('deploy', 'workflow-templates', f)), ...own];

/** The jobs of a workflow as text blocks (2-space job keys under `jobs:`). @param {string} s */
function jobs(s) {
  const body = s.slice(s.indexOf('\njobs:\n') + 7);
  /** @type {Record<string, string>} */
  const out = {};
  for (const m of body.split(/\n(?=  [a-z][a-z0-9_-]*:\n)/)) { const k = /^\s*([a-z][a-z0-9_-]*):/.exec(m); if (k) out[k[1]] = m; }
  return out;
}

/** The `run: |` block of the step with this name, dedented. @param {string} job @param {string} name */
function runOf(job, name) {
  const i = job.indexOf(`- name: ${name}`);
  assert.ok(i >= 0, `step ${name}`);
  const rest = job.slice(i).split('\n');
  const start = rest.findIndex((l) => /^\s+run: /.test(l));
  const one = /^\s+run: (?!\|$)(.+)$/.exec(rest[start]);
  if (one) return one[1];
  const lines = [];
  for (const l of rest.slice(start + 1)) { if (/^\s{10}\S|^\s*$/.test(l)) lines.push(l.slice(10)); else break; }
  return lines.join('\n');
}

test('every external action is pinned to a full commit SHA with its version noted', () => {
  for (const f of files) {
    for (const [, ref] of readFileSync(path.join(root, f), 'utf8').matchAll(/uses:\s*(\S+.*)$/gm)) {
      if (ref.startsWith('./')) continue;
      assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+){1,2}$/, `${f}: ${ref}`);
    }
  }
  // One SHA per action everywhere (an update changes all of them together).
  /** @type {Map<string, Set<string>>} */
  const seen = new Map();
  for (const f of files) for (const [, a, sha] of readFileSync(path.join(root, f), 'utf8').matchAll(/uses:\s*([\w.-]+\/[\w.-]+)@([0-9a-f]{40}) # (v[\d.]+)/g)) seen.set(`${a}`, (seen.get(a) ?? new Set()).add(sha));
  for (const [a, s] of seen) if (a !== 'actions/checkout') assert.equal(s.size, 1, `${a} pinned to different SHAs`);
  assert.ok(existsSync(path.join(root, '.github', 'dependabot.yml')));
  const doc = readFileSync(path.join(root, 'docs', 'GITHUB_ACTIONS.md'), 'utf8');
  for (const f of files) for (const [, a, sha, v] of readFileSync(path.join(root, f), 'utf8').matchAll(/uses:\s*([\w.-]+\/[\w.-]+)@([0-9a-f]{40}) # (v[\d.]+)/g)) {
    assert.ok(doc.includes(`| \`${a}\` | ${v} | \`${sha}\``), `docs/GITHUB_ACTIONS.md lists ${a} ${v} ${sha}`);
  }
  assert.ok(existsSync(path.join(tplDir, 'dependabot.yml')));
});

test('templates: least privilege per job, model secret only in the agent step, none in the push job', () => {
  for (const t of templates) {
    const s = readFileSync(path.join(tplDir, t), 'utf8');
    assert.match(s, /^permissions:\n {2}contents: read\n/m, t);
    const j = jobs(s);
    assert.deepEqual(Object.keys(j).sort(), ['agent', 'push'], t);
    assert.match(j.agent, /\n {4}permissions:\n {6}contents: read\n {4}steps:/, `${t} agent`);
    assert.match(j.push, /\n {4}permissions:\n {6}contents: write\n {4}steps:/, `${t} push`);
    assert.doesNotMatch(j.push, /secrets\./, `${t}: push job must not see a secret`);
    const secrets = [...j.agent.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);
    assert.equal(secrets.length, 1, `${t}: exactly one model secret`);
    assert.doesNotMatch(j.agent, /^\s+env:\n(\s+\w+: .*\n)*\s+\w+: \$\{\{ secrets\./m, `${t}: the secret is an action input, not an env of a shell step`);
    for (const m of s.matchAll(/^(\s+)run: (.*)$/gm)) {
      const block = m[2] === '|' ? s.slice(m.index + m[0].length).split('\n').slice(1).filter((l, i, all) => all.slice(0, i + 1).every((x) => x.startsWith(`${m[1]}  `) || !x.trim())).join('\n') : m[2];
      assert.doesNotMatch(block, /\$\{\{/, `${t}: no expression inside run (inputs reach shells only through env)`);
    }
    assert.match(j.agent, /persist-credentials: false/, `${t}: the agent job stores no token`);
    assert.match(j.push, /persist-credentials: false/, `${t}: the push job keeps no token in .git/config`);
  }
});

const git = (/** @type {string} */ cwd, /** @type {string[]} */ a, /** @type {Record<string, string>} */ env = {}) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
/** @param {string} cwd @param {string} script @param {Record<string, string>} env */
const bash = (cwd, script, env) => spawnSync('bash', ['-e', '-c', script], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, ...env } });

test('collect step: git config the agent planted in .git/ never runs; push step refuses .github/ even as a rename', () => {
  const w = mkdtempSync(path.join(tmpdir(), 'nb-wf-'));
  try {
    for (const t of templates) {
      const j = jobs(readFileSync(path.join(tplDir, t), 'utf8'));
      const repo = path.join(w, t, 'repo'); const temp = path.join(w, t, 'tmp'); mkdirSync(repo, { recursive: true }); mkdirSync(temp);
      git(repo, ['init', '-q']); mkdirSync(path.join(repo, '.github')); writeFileSync(path.join(repo, 'a.txt'), 'aaaa'); writeFileSync(path.join(repo, 'w.yml'), 'x'); git(repo, ['add', '-A']); git(repo, ['commit', '-qm', 'i']);
      const out = path.join(w, t, 'gh-output'); writeFileSync(out, '');
      assert.equal(bash(repo, runOf(j.agent, 'Keep a pristine copy of the git metadata'), { RUNNER_TEMP: temp, GITHUB_OUTPUT: out }).status, 0);
      const sum = /^sum=([0-9a-f]{64})$/m.exec(readFileSync(out, 'utf8'))?.[1] ?? '';
      assert.ok(sum, `${t}: fingerprint written to the step output`);
      // The "agent": plants a filter driver in .git/config and changes a file of the same size.
      const leak = path.join(w, t, 'leak');
      git(repo, ['config', 'filter.x.clean', `sh -c 'touch ${leak}; cat'`]);
      writeFileSync(path.join(repo, '.gitattributes'), '* filter=x\n'); writeFileSync(path.join(repo, 'a.txt'), 'bbbb');
      const c = bash(repo, runOf(j.agent, 'Collect the changes as a patch'), { RUNNER_TEMP: temp, PRISTINE_SUM: sum });
      assert.equal(c.status, 0, c.stderr);
      assert.ok(!existsSync(leak), `${t}: planted filter ran`);
      // The agent can also write the pristine copy: then nothing is collected and nothing runs.
      const pristineCfg = path.join(temp, 'pristine.git', 'config');
      const cfgBefore = readFileSync(pristineCfg, 'utf8');
      writeFileSync(pristineCfg, `${cfgBefore}[filter "x"]\n\tclean = sh -c 'touch ${leak}; cat'\n`);
      const c2 = bash(repo, runOf(j.agent, 'Collect the changes as a patch'), { RUNNER_TEMP: temp, PRISTINE_SUM: sum });
      assert.notEqual(c2.status, 0, `${t}: tampered pristine copy accepted`);
      assert.match(c2.stdout, /pristine git metadata was changed/);
      assert.ok(!existsSync(leak), `${t}: planted filter in the pristine copy ran`);
      writeFileSync(pristineCfg, cfgBefore);
      assert.match(readFileSync(path.join(temp, 'nordbrise.patch'), 'utf8'), /\+bbbb/);
      // Push step: a patch that renames a file into .github/ is refused.
      const clone = path.join(w, t, 'clone'); git(w, ['clone', '-q', repo, clone]);
      const bad = path.join(w, t, 'patch'); mkdirSync(bad);
      git(repo, ['reset', '-q', '--hard']); git(repo, ['mv', 'w.yml', '.github/w.yml']);
      writeFileSync(path.join(bad, 'nordbrise.patch'), git(repo, ['diff', '--cached', '--binary']).stdout);
      const p = bash(clone, runOf(j.push, 'Push the changes to the task branch only'), { RUNNER_TEMP: path.join(w, t), TASK_ID: 'ct_0123456789ab', BRANCH: 'nordbrise/x' });
      assert.notEqual(p.status, 0, `${t}: rename into .github/ accepted`);
      assert.match(p.stdout, /touches \.github\/; refused/);
      // A new file whose name git would print quoted (non-ASCII) under .github/ is refused too.
      git(repo, ['reset', '-q', '--hard']); mkdirSync(path.join(repo, '.github', 'actionsé'), { recursive: true });
      writeFileSync(path.join(repo, '.github', 'actionsé', 'action.yml'), 'x'); git(repo, ['add', '-A']);
      writeFileSync(path.join(bad, 'nordbrise.patch'), git(repo, ['diff', '--cached', '--binary']).stdout);
      const clone2 = path.join(w, t, 'clone2'); git(w, ['clone', '-q', repo, clone2]);
      const q = bash(clone2, runOf(j.push, 'Push the changes to the task branch only'), { RUNNER_TEMP: path.join(w, t), TASK_ID: 'ct_0123456789ab', BRANCH: 'nordbrise/x' });
      assert.notEqual(q.status, 0, `${t}: quoted name under .github/ accepted`);
      assert.match(q.stdout, /touches \.github\/; refused/);
    }
  } finally { rmSync(w, { recursive: true, force: true }); }
});
