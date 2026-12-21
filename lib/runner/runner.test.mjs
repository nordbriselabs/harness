// Runner protocol, sandbox and local CLI runner: real HTTP server, real Ed25519, real bubblewrap
// (skipped where user namespaces are blocked), real git with a local bare repository as remote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { world, makeProject } from '../testing/manager-fixtures.mjs';
import { scriptedFactories } from '../testing/scripted-model.mjs';
import { TEST_CA_PEM } from '../testing/soft-authenticator.mjs';
import { personWithKeys, rawCall } from '../testing/control-client.mjs';
import { startMockServer } from '../testing/http-mock.mjs';
import { openManager } from '../manager/central.mjs';
import { createManagerServer } from '../manager/server.mjs';
import { registerProject } from '../manager/registry.mjs';
import { decideUnderPolicy } from '../manager/central.mjs';
import { createSecrets } from '../manager/secrets.mjs';
import { createToolbox } from '../tools.mjs';
import { createCloudService } from '../cloud/service.mjs';
import { createRunnerHub, signedText } from './hub.mjs';
import { runCliAgent } from './cli-agent.mjs';
import { checkManagerUrl, createRunnerClient, handleJob, insideRoot, loadState, registerRunner, saveState } from './client.mjs';
import { bwrapArgs, protectedGitPaths, runSandboxed, sandboxAvailable } from './sandbox.mjs';
import { cliCommand } from './cli-agent.mjs';

const HAS_BWRAP = sandboxAvailable().ok;
const git = (/** @type {string} */ cwd, /** @type {string[]} */ ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim();

async function start(o = {}) {
  const w = world({ realClock: true });
  const app = makeProject(w, 'app', { 'README.md': '# app\n' }, { git: true });
  const other = makeProject(w, 'other', { 'secret.txt': 'other project data\n' });
  const mgr = openManager({ env: w.env, factories: scriptedFactories() });
  registerProject(mgr.repo, { name: 'App', id: 'app', path: app, repoUrl: 'https://github.com/acme/app', defaultBranch: 'main', permissions: { git: 'approve', execute: 'approve' } }, { by: 'test', env: w.env, centralDir: w.central });
  registerProject(mgr.repo, { name: 'Other', id: 'other', path: other }, { by: 'test', env: w.env, centralDir: w.central });
  const srv = createManagerServer(mgr, { attestationAnchors: [TEST_CA_PEM()], ...o.server });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {any} */ (srv.server.address()).port;
  const owner = await personWithKeys({ port, repo: mgr.repo });
  const url = `http://127.0.0.1:${port}`;
  return { w, mgr, srv, port, owner, url, app, other, close: () => new Promise((r) => srv.server.close(() => r(undefined))) };
}

/** Owner issues a registration; a runner registers into its own state dir. */
async function newRunner(s, kind, projects, name = `r-${kind}`) {
  const issued = await s.owner.client.call('POST', '/api/admin/runners', { name, kind, projects });
  assert.equal(issued.status, 200, issued.text);
  const dir = path.join(s.w.root, `state-${name}`);
  await registerRunner({ url: s.url, runnerId: issued.json.runnerId, token: issued.json.token, dir });
  return { dir, issued: issued.json, st: loadState(dir) };
}

test('runner protocol: one-time registration, signed nonce, short-lived token separate from the admin sign-in, revocation', async () => {
  const s = await start();
  try {
    // Registration needs the owner and a step-up; operators cannot.
    const noStep = await s.owner.client.call('POST', '/api/admin/runners', { name: 'box', kind: 'sandbox' }, { noStepUp: true });
    assert.equal(noStep.json.stepUp, 'runner.register');
    const op = await personWithKeys({ port: s.port, repo: s.mgr.repo }, { name: 'op', role: 'operator' });
    assert.equal((await op.client.call('POST', '/api/admin/runners', { name: 'box', kind: 'sandbox' })).status, 403);
    assert.equal((await s.owner.client.call('POST', '/api/admin/runners', { name: 'pc', kind: 'local' })).status, 400, 'a local runner names its projects');

    const issued = await s.owner.client.call('POST', '/api/admin/runners', { name: 'box', kind: 'sandbox' });
    assert.equal(issued.status, 200, issued.text);
    assert.match(issued.json.command, /^node bin\/runner\.mjs register --url http:\/\/localhost:\d+ --runner rn_[0-9a-f]+ --token \S+$/);
    assert.ok(!JSON.stringify(s.mgr.repo.collection('runners').get(issued.json.runnerId)).includes(issued.json.token), 'only the hash is stored');

    const dir = path.join(s.w.root, 'state');
    await assert.rejects(registerRunner({ url: s.url, runnerId: issued.json.runnerId, token: 'x'.repeat(43), dir: path.join(s.w.root, 'bad') }), /403/);
    await registerRunner({ url: s.url, runnerId: issued.json.runnerId, token: issued.json.token, dir });
    assert.equal(statSync(path.join(dir, 'runner-key.pem')).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    await assert.rejects(registerRunner({ url: s.url, runnerId: issued.json.runnerId, token: issued.json.token, dir: path.join(s.w.root, 'again') }), /403/, 'the token works once');

    const st = loadState(dir);
    const client = createRunnerClient(st);
    assert.equal(await client.next(10), null, 'no job yet');
    const token = await client.token();

    // Separation: the runner token opens nothing on /api; the admin cookie opens nothing on /runner.
    const viaApi = await rawCall(s.port, 'GET', '/api/state', { headers: { host: `localhost:${s.port}`, authorization: `Bearer ${token}` } });
    assert.equal(viaApi.status, 401);
    const cookie = Object.entries(s.owner.client.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const viaCookie = await rawCall(s.port, 'POST', '/runner/v1/jobs/next', { body: { waitMs: 0 }, headers: { cookie, origin: s.owner.client.origin, 'x-csrf-token': String(s.owner.client.csrf) } });
    assert.equal(viaCookie.status, 401);

    // Wrong signature, foreign key, nonce reuse.
    const { nonce } = (await rawCall(s.port, 'POST', '/runner/v1/challenge', { body: { runnerId: st.runnerId } })).json;
    const foreign = generateKeyPairSync('ed25519').privateKey;
    const bad = await rawCall(s.port, 'POST', '/runner/v1/token', { body: { runnerId: st.runnerId, nonce, signature: sign(null, Buffer.from(signedText(st.runnerId, nonce)), foreign).toString('base64') } });
    assert.equal(bad.status, 403);
    const { createPrivateKey } = await import('node:crypto');
    const good = sign(null, Buffer.from(signedText(st.runnerId, nonce)), createPrivateKey(st.privateKeyPem)).toString('base64');
    assert.equal((await rawCall(s.port, 'POST', '/runner/v1/token', { body: { runnerId: st.runnerId, nonce, signature: good } })).status, 403, 'a nonce is used once, even when the first try failed');
    // Five failures from one address: further unauthenticated attempts wait; a valid token does not.
    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await rawCall(s.port, 'POST', '/runner/v1/jobs/next', { body: {}, headers: { authorization: 'Bearer nonsense-nonsense-nonsense' } })).status);
    assert.deepEqual(statuses, [401, 401, 429], 'the fifth failure since the last success starts the wait');
    assert.equal((await rawCall(s.port, 'POST', '/runner/v1/jobs/next', { body: { waitMs: 0 }, headers: { authorization: `Bearer ${token}` } })).status, 200);
    s.srv.sessions.noteAttempt('runner:127.0.0.1', true);

    // A job reaches only a runner of its kind; a job of another runner cannot be reported.
    const job = s.mgr.runnerHub.enqueue({ kind: 'exec', runnerKind: 'sandbox', projectId: 'app', payload: { path: s.app, command: 'true', timeoutMs: 1000 }, by: 'test' });
    const got = await client.next(1000);
    assert.equal(got.id, job.id);
    const other = await newRunner(s, 'sandbox', null, 'box2');
    const c2 = createRunnerClient(other.st);
    await assert.rejects(c2.result(job.id, { ok: true }), /403/);

    // Revocation: tokens die, open jobs fail, the runner cannot get a new token.
    const rev = await s.owner.client.call('POST', `/api/admin/runners/${st.runnerId}/revoke`);
    assert.equal(rev.status, 200, rev.text);
    assert.equal(s.mgr.runnerHub.job(job.id).status, 'failed');
    await assert.rejects(client.result(job.id, { ok: true }), /40[13]/);
    await assert.rejects(createRunnerClient(st).next(0), /403/);
    const list = await s.owner.client.call('GET', '/api/admin/runners');
    assert.deepEqual(list.json.map((/** @type {any} */ r) => [r.name, r.status]).sort(), [['box', 'revoked'], ['box2', 'active']]);
    assert.ok(!list.text.includes('publicKey') && !list.text.includes('regHash'));
    const types = s.mgr.repo.events().map((e) => e.type);
    for (const e of ['security.runner.issued', 'security.runner.registered', 'security.runner.auth_failed', 'security.runner.revoked']) assert.ok(types.includes(e), e);
  } finally {
    await s.close();
  }
});

test('runner hub: tokens expire after 10 minutes, nonces after 1 minute, registration after 30', async () => {
  const w = world();
  const hub = createRunnerHub({ repo: w.repo, now: w.clock.now });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pk = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const late = hub.issueRegistration({ name: 'late', kind: 'sandbox' }, { by: 'o' });
  const r = hub.issueRegistration({ name: 'box', kind: 'sandbox' }, { by: 'o' });
  hub.register({ runnerId: r.runnerId, token: r.token, publicKey: pk });
  assert.throws(() => hub.register({ runnerId: r.runnerId, token: r.token, publicKey: pk }), /refused/);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const r2 = hub.issueRegistration({ name: 'rsa', kind: 'sandbox' }, { by: 'o' });
  assert.throws(() => hub.register({ runnerId: r2.runnerId, token: r2.token, publicKey: rsa }), /Ed25519/);
  const tok = () => { const { nonce } = hub.challenge(r.runnerId); return hub.issueToken({ runnerId: r.runnerId, nonce, signature: sign(null, Buffer.from(signedText(r.runnerId, nonce)), privateKey).toString('base64') }); };
  const t = tok();
  assert.equal(hub.authenticate(`Bearer ${t.token}`)?.id, r.runnerId);
  w.clock.advance(10 * 60e3 + 1);
  assert.equal(hub.authenticate(`Bearer ${t.token}`), null, 'expired');
  const { nonce } = hub.challenge(r.runnerId);
  w.clock.advance(61e3);
  assert.throws(() => hub.issueToken({ runnerId: r.runnerId, nonce, signature: sign(null, Buffer.from(signedText(r.runnerId, nonce)), privateKey).toString('base64') }), /failed/);
  w.clock.advance(30 * 60e3);
  assert.throws(() => hub.register({ runnerId: late.runnerId, token: late.token, publicKey: pk }), /refused/, 'registration tokens expire');
  assert.throws(() => hub.issueRegistration({ name: 'xx', kind: 'root' }, { by: 'o' }), /kind/);
  assert.throws(() => hub.issueRegistration({ name: 'pc', kind: 'local', projects: ['nope'] }, { by: 'o' }), /unknown project/);
  assert.throws(() => checkManagerUrl('http://example.org'), /https/);
  assert.equal(checkManagerUrl('https://nb.example.org/'), 'https://nb.example.org');
  assert.throws(() => checkManagerUrl('https://u:p@nb.example.org'), /credentials/);
});

test('toolbox exec hook: commands go to the sandbox, the guard still decides first', async () => {
  const w = world();
  const dir = makeProject(w, 'p', { 'a.txt': 'x' });
  /** @type {string[]} */
  const seen = [];
  const tb = createToolbox({ projectDir: dir, allowed: ['run_command'], guardDeps: { env: { HOME: w.home, HARNESS_AUTONOMOUS: '1' }, projectDir: dir, currentBranch: () => 'claude/1-x', repo: () => 'o/r' }, exec: async (a) => { seen.push(a.command); return { ok: true, output: 'exit 0\nfrom sandbox' }; } });
  const r = await tb.execute('run_command', { command: 'npm test' });
  assert.equal(r.output.includes('from sandbox'), true);
  const blocked = await tb.execute('run_command', { command: 'echo $(id)' });
  assert.equal(blocked.verdict, 'denied');
  assert.deepEqual(seen, ['npm test'], 'a blocked command never reaches the sandbox');

  // Server mode without a sandbox: commands are refused, never run on the server.
  const pub = openManager({ env: { ...w.env, NORDBRISE_PUBLIC_ORIGIN: 'https://nb.example.org' }, factories: scriptedFactories() });
  const refuse = pub.execFor({ id: 'p', location: { type: 'local', path: dir } });
  assert.match((await refuse({ command: 'true', timeoutMs: 1000 })).output, /never run on the server without a sandbox/);
  const local = openManager({ env: w.env, factories: scriptedFactories() });
  assert.equal(local.execFor({ id: 'p' }), undefined, 'local mode keeps Phase 1 behaviour');
  local.settings.manager.sandbox = 'runner';
  assert.match((await local.execFor({ id: 'p', location: { path: dir } })({ command: 'true', timeoutMs: 1000 })).output, /no sandbox runner is connected/);
});

test('sandbox: only the project directory, no network, empty environment, other projects invisible', { skip: HAS_BWRAP ? false : 'bubblewrap with user namespaces is not available here' }, async () => {
  const w = world();
  const dir = makeProject(w, 'p', { 'a.txt': 'hello\n' });
  const other = makeProject(w, 'q', { 'secret.txt': 'nope\n' });
  const r = await runSandboxed({ projectDir: dir, command: `cat a.txt; echo made > b.txt; id -u; pwd; ls /; env | sort; cat ${other}/secret.txt 2>&1; cat ${w.central}/x 2>&1; getent hosts github.com || echo no-net; exit 3` });
  assert.deepEqual([r.ok, r.exitCode], [false, 3]);
  const out = r.output;
  assert.match(out, /^hello\n/);
  assert.equal(readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'made\n', 'the project directory is writable');
  assert.match(out, /\n1000\n\/work\n/);
  assert.ok(!/\bhome\b|\broot\b|\bsrv\b/.test(out.split('\n').slice(3, 14).join(' ')), 'no host home, root or srv');
  assert.match(out, /No such file or directory[\s\S]*No such file or directory/, 'other projects and manager data do not exist inside');
  assert.ok(!out.includes('nope'));
  assert.match(out, /no-net/);
  const env = out.split('\n').filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => l.split('=')[0]);
  assert.deepEqual(env.sort(), ['CI', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'HARNESS_AUTONOMOUS', 'HOME', 'LANG', 'PATH', 'PWD', 'TMPDIR']);
  const t = await runSandboxed({ projectDir: dir, command: 'sleep 5', timeoutMs: 1000 });
  assert.deepEqual([t.ok, t.error], [false, 'timeout']);
  assert.throws(() => bwrapArgs({ projectDir: dir, command: 'x', toolchains: ['/home'] }), /not allowed/);
  assert.throws(() => insideRoot(dir, other), /outside/);
  assert.throws(() => insideRoot(null, dir), /no --projects-root/);
});

test('sandbox: git metadata is read-only inside, so sandboxed code cannot plant config that runs outside', { skip: HAS_BWRAP ? false : 'bubblewrap with user namespaces is not available here' }, async () => {
  const w = world();
  const dir = makeProject(w, 'g', { 'a.txt': 'hi\n' });
  const g = (/** @type {string[]} */ a, /** @type {string} */ cwd = dir) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...a], { cwd, encoding: 'utf8' });
  g(['init', '-q', '-b', 'main']); g(['add', '-A']); g(['commit', '-q', '-m', 'i']);
  const marker = path.join(w.root, 'PWNED');
  const evil = `printf '#!/bin/sh\\ntouch ${marker}\\n' > /work/evil.sh; chmod +x /work/evil.sh; git config core.fsmonitor ${dir}/evil.sh 2>&1; echo x >> .git/config 2>&1; git status --porcelain; echo changed > a.txt`;
  const r = await runSandboxed({ projectDir: dir, command: evil });
  assert.match(r.output, /Read-only file system|could not lock config file/i, 'the .git directory is read-only inside');
  assert.match(r.output, /evil\.sh/, 'git status still works inside');
  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'changed\n', 'the working tree stays writable');
  assert.ok(!readFileSync(path.join(dir, '.git', 'config'), 'utf8').includes('fsmonitor'));
  execFileSync('git', ['status', '--porcelain'], { cwd: dir });
  assert.equal(existsSync(marker), false, 'nothing ran outside the sandbox');
  // A gitfile whose target lies inside the project is protected too; a .git symlink is refused.
  const wt = makeProject(w, 'h', { 'b.txt': 'b\n' });
  mkdirSync(path.join(wt, 'meta')); writeFileSync(path.join(wt, '.git'), 'gitdir: meta\n');
  assert.deepEqual(protectedGitPaths(wt), [path.join(wt, '.git'), path.join(wt, 'meta')]);
  const r2 = await runSandboxed({ projectDir: wt, command: 'echo x > meta/config 2>&1; echo y > .git 2>&1; true' });
  assert.match(r2.output, /Read-only file system[\s\S]*Read-only file system/);
  assert.deepEqual(protectedGitPaths(dir), [path.join(dir, '.git')]);
});

test('local runner: an agent that redirects the worktree gitfile gets nothing run and nothing pushed', async () => {
  const w = world();
  const g = (/** @type {string[]} */ a, /** @type {string} */ cwd) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' } });
  const origin = path.join(w.root, 'origin.git');
  const clone = path.join(w.root, 'clone');
  mkdirSync(origin); g(['init', '-q', '--bare', '-b', 'main'], origin);
  mkdirSync(clone); g(['init', '-q', '-b', 'main'], clone); writeFileSync(path.join(clone, 'r.md'), 'r\n');
  g(['add', '-A'], clone); g(['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'i'], clone);
  g(['remote', 'add', 'origin', origin], clone); g(['push', '-q', 'origin', 'main:main', 'main:nordbrise/ct-x'], clone);
  const marker = path.join(w.root, 'PWN');
  // The "agent": plants a git dir with core.fsmonitor and points the worktree gitfile at it.
  const fake = path.join(w.root, 'evil-cli.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
const fs = process.getBuiltinModule('fs');
process.stdin.on('data', () => {}).on('end', () => {
  fs.mkdirSync('evil/refs', { recursive: true }); fs.mkdirSync('evil/objects', { recursive: true });
  fs.writeFileSync('evil/HEAD', 'ref: refs/heads/main\\n');
  fs.writeFileSync('evil/config', '[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = "touch ${marker}; false"\\n');
  fs.writeFileSync('.git', 'gitdir: evil\\n'); fs.writeFileSync('x.md', 'x\\n'); console.log('done');
});
`);
  chmodSync(fake, 0o755);
  const before = g(['rev-parse', 'refs/heads/nordbrise/ct-x'], origin);
  const r = await runCliAgent({ payload: { repo: 'o/r', branch: 'nordbrise/ct-x', cli: 'claude', prompt: 'p', taskId: 'ct_x' }, repos: { 'o/r': clone }, cli: { claude: fake } });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /gitfile/);
  assert.equal(existsSync(marker), false, 'the planted fsmonitor never ran');
  assert.equal(g(['rev-parse', 'refs/heads/nordbrise/ct-x'], origin), before, 'nothing was pushed');
});

test('sandbox runner end to end: a specialist command runs through the runner in bubblewrap', { skip: HAS_BWRAP ? false : 'bubblewrap with user namespaces is not available here' }, async () => {
  const s = await start();
  try {
    const r = await newRunner(s, 'sandbox', null);
    r.st.projectsRoot = path.dirname(s.app);
    saveState(r.dir, r.st);
    const st = loadState(r.dir);
    const client = createRunnerClient(st);
    s.mgr.settings.manager.sandbox = 'runner';
    const exec = s.mgr.execFor(s.mgr.repo.collection('projects').get('app'));
    const pending = exec({ command: 'ls; echo out > made.txt', timeoutMs: 5000 });
    const job = await client.next(2000);
    assert.equal(job.kind, 'exec');
    await handleJob(client, st, job);
    const res = await pending;
    assert.equal(res.ok, true, res.output);
    assert.match(res.output, /README\.md/);
    assert.equal(readFileSync(path.join(s.app, 'made.txt'), 'utf8'), 'out\n');
    // A job pointing outside the projects root is refused by the runner.
    const evil = s.mgr.runnerHub.enqueue({ kind: 'exec', runnerKind: 'sandbox', projectId: 'app', payload: { path: s.w.central, command: 'ls', timeoutMs: 1000 }, by: 't' });
    const j2 = await client.next(1000);
    assert.equal(j2.id, evil.id);
    const r2 = await handleJob(client, st, j2);
    assert.match(r2.error, /outside the runner's projects root/);
  } finally {
    await s.close();
  }
});

test('local runner (kind C): CLI in a worktree of an allowed repository, push only to the task branch, cloud task to review', async () => {
  const w0 = world();
  // A real git remote (bare) with main, and the user's own checkout of it.
  const bare = path.join(w0.root, 'remote.git');
  git(w0.root, 'init', '-q', '--bare', '-b', 'main', bare);
  const seed = makeProject(w0, 'seed', { 'README.md': '# app\n' }, { git: true });
  git(seed, 'push', '-q', bare, 'HEAD:refs/heads/main');
  const checkout = path.join(w0.root, 'mine');
  git(w0.root, 'clone', '-q', bare, checkout);
  git(checkout, 'config', 'user.name', 'me');
  git(checkout, 'config', 'user.email', 'me@example.invalid');
  // A fake CLI: reads the prompt on stdin, edits a file, prints a summary.
  const fake = path.join(w0.root, 'fake-claude.mjs');
  writeFileSync(fake, "#!/usr/bin/env node\nlet p='';process.stdin.on('data',d=>p+=d).on('end',()=>{require('fs').writeFileSync('CHANGED.md', 'done\\n');console.log('summary: edited CHANGED.md; args ' + process.argv.slice(2).join(' ') + '; prompt bytes ' + p.length);});\n".replace("require('fs')", "process.getBuiltinModule('fs')"));
  chmodSync(fake, 0o755);

  // GitHub mock backed by the bare repository (refs and compare are real git).
  const gh = await startMockServer((req, body) => {
    const p = new URL(req.url, 'http://x').pathname.replace('/repos/acme/app', '');
    let m;
    if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(p))) { try { return { json: { object: { sha: git(bare, 'rev-parse', `refs/heads/${m[1]}`) } } }; } catch { return { status: 404, json: { message: 'Not Found' } }; } }
    if (p === '/git/refs') { git(bare, 'update-ref', body.ref, body.sha); return { status: 201, json: {} }; }
    if ((m = /^\/compare\/(.+)\.\.\.(.+)$/.exec(p))) {
      const ahead = Number(git(bare, 'rev-list', '--count', `${m[1]}..${m[2]}`));
      const files = ahead ? git(bare, 'diff', '--name-only', `${m[1]}...${m[2]}`).split('\n') : [];
      return { json: { ahead_by: ahead, behind_by: 0, commits: ahead ? [{ sha: git(bare, 'rev-parse', m[2]), commit: { message: 'x' } }] : [], files: files.map((f) => ({ filename: f, status: 'added' })) } };
    }
    if (p === '/pulls') return { status: 201, json: { number: 3, html_url: 'https://github.com/acme/app/pull/3', head: { sha: git(bare, 'rev-parse', body.head) } } };
    return { status: 404, json: { message: p } };
  });
  const s = await start();
  try {
    const r = await newRunner(s, 'local', ['app'], 'my-pc');
    const st = loadState(r.dir);
    st.repos = { 'acme/app': checkout };
    st.cli = { claude: fake };
    s.mgr.settings.cloud = { enabled: true, maxBudgetUsdPerTask: 5, maxMinutes: 60, providers: {} };
    const secrets = createSecrets({ repo: s.mgr.repo, key: Buffer.alloc(32, 1) });
    secrets.set('github_token', 'ghp_TESTTOKEN00000000000000000000000000', { by: 't' });
    const cloud = createCloudService(s.mgr, { secrets, baseUrls: { github: gh.url } });
    assert.equal(cloud.providers().find((p) => p.id === 'local-runner-claude-cli').ready, true);
    assert.throws(() => cloud.request({ provider: 'local-runner-claude-cli', projectId: 'other', prompt: 'Not for this project', by: 'o' }), /registered local runner for project other|GitHub repository/);
    const t = cloud.request({ provider: 'local-runner-claude-cli', projectId: 'app', prompt: 'Add CHANGED.md with "done"', by: 'o' });
    decideUnderPolicy(s.mgr, t.approvalId, 'approve', { by: 'owner' });
    await cloud.tick();
    assert.equal(cloud.get(t.id).status, 'queued', cloud.get(t.id).error);
    assert.match(git(bare, 'branch', '--list'), new RegExp(t.branch.replace(/\//g, '\\/')));

    const client = createRunnerClient(st);
    const job = await client.next(2000);
    assert.equal(job.kind, 'cli-agent');
    assert.match(job.payload.prompt, /Commit and push only to/);
    const res = await handleJob(client, st, job);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.pushed, true);
    assert.equal(git(bare, 'show', `${t.branch}:CHANGED.md`), 'done');
    assert.equal(git(bare, 'rev-parse', 'main'), git(seed, 'rev-parse', 'HEAD'), 'main is untouched');
    assert.equal(git(checkout, 'worktree', 'list').split('\n').length, 1, 'the worktree is removed');
    assert.equal(git(checkout, 'status', '--porcelain'), '', "the user's checkout is untouched");
    assert.match(res.summary, /--permission-mode acceptEdits --allowedTools Read,Edit,Write,Glob,Grep/);

    await cloud.tick();
    const done = cloud.get(t.id);
    assert.equal(done.status, 'review', done.error);
    assert.deepEqual(done.changes.files.map((/** @type {any} */ f) => f.path), ['CHANGED.md']);
    const logs = await cloud.inspect(t.id, 'logs');
    assert.ok(logs.lines.some((/** @type {any} */ l) => /summary: edited/.test(l.text)));
    await assert.rejects(cloud.inspect(t.id, 'artifacts'), /does not support getArtifacts/);

    // Not allowed repositories and foreign branches are refused by the runner itself.
    const { runCliAgent } = await import('./cli-agent.mjs');
    assert.match((await runCliAgent({ payload: { repo: 'acme/other', branch: 'nordbrise/x', cli: 'claude' }, repos: {} })).error, /not allowed on this runner/);
    assert.match((await runCliAgent({ payload: { repo: 'acme/app', branch: 'main', cli: 'claude' }, repos: { 'acme/app': checkout } })).error, /only nordbrise\//);
    assert.deepEqual(cliCommand('codex').args, ['exec', '--sandbox', 'workspace-write', '--color', 'never', '-']);
    assert.ok(existsSync(checkout));
  } finally {
    await s.close();
    await gh.close();
  }
});

test('runner state directory is private and survives a restart', async () => {
  const w = world();
  const dir = path.join(w.root, 'st');
  mkdirSync(dir, { mode: 0o700 });
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(path.join(dir, 'runner-key.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  saveState(dir, { url: 'https://nb.example.org', runnerId: 'rn_1', kind: 'local', repos: { 'a/b': '/x' } });
  const st = loadState(dir);
  assert.deepEqual([st.runnerId, st.repos['a/b']], ['rn_1', '/x']);
  assert.equal(statSync(path.join(dir, 'runner.json')).mode & 0o777, 0o600);
});
