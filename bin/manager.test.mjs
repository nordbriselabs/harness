// CLI tests of the Central AI Manager: real manager, real project directories, scripted model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from './manager.mjs';
import { scriptedFactories } from '../lib/testing/scripted-model.mjs';
import { world, makeProject } from '../lib/testing/manager-fixtures.mjs';
import { DEMO_PROJECTS } from '../lib/manager/demo.mjs';

test('refused in autonomous runs; help works', async () => {
  const w = world();
  const r = await main(['tasks'], { env: { ...w.env, HARNESS_AUTONOMOUS: '1' } });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /never runs in autonomous runs/);
  assert.equal((await main(['help'], { env: w.env })).code, 0);
  assert.equal((await main(['nope'], { env: w.env })).code, 2);
});

test('admin init, users, recovery-token; serve needs an owner and stays on loopback', async () => {
  const w = world();
  const s = await main(['serve', '--port', '0'], { env: w.env });
  assert.equal(s.code, 1);
  assert.match(s.stderr, /admin init/);
  assert.equal((await main(['passwd'], { env: w.env })).code, 2, 'there is no password command any more');
  assert.equal((await main(['admin', 'init'], { env: w.env })).code, 1, 'a name is needed');
  const init = await main(['admin', 'init', '--name', 'Ada'], { env: w.env });
  assert.equal(init.code, 0, init.stderr);
  assert.match(init.stdout, /^http:\/\/localhost:4780\/#setup=[A-Za-z0-9_-]{43}\n$/);
  assert.match(init.stderr, /main key and your backup key/);
  const again = await main(['admin', 'init', '--name', 'Ada'], { env: w.env });
  assert.equal(again.code, 0, 'no key yet: a new setup link replaces the old one');
  assert.notEqual(again.stdout, init.stdout);
  const users = JSON.parse((await main(['admin', 'users'], { env: w.env })).stdout);
  assert.equal(users.length, 1);
  assert.equal(users[0].role, 'owner');
  assert.ok(!JSON.stringify(users).includes('handle'), 'no internal values');
  assert.equal((await main(['admin', 'recovery-token', '--user', 'nobody'], { env: w.env })).code, 1);
  const rec = await main(['admin', 'recovery-token', '--user', 'ada'], { env: w.env });
  assert.equal(rec.code, 0);
  assert.match(rec.stdout, /#recover=/);
  assert.match(rec.stderr, /One of the recovery codes is needed/);
  const bg = await main(['admin', 'recovery-token', '--user', 'Ada', '--break-glass'], { env: w.env });
  assert.match(bg.stderr, /BREAK-GLASS/);
  const pub = await main(['admin', 'init', '--name', 'Ada'], { env: { ...w.env, NORDBRISE_PUBLIC_ORIGIN: 'https://nb.example.org' } });
  assert.match(pub.stdout, /^https:\/\/nb\.example\.org\/#setup=/);
  assert.equal((await main(['serve', '--port', '0', '--host', '0.0.0.0'], { env: w.env })).code, 1, 'no other interface in local mode');
  /** @type {any} */
  let srv = null;
  const done = main(['serve', '--port', '0'], { env: w.env, log: () => {}, listen: (x) => { srv = x; } });
  for (let i = 0; i < 100 && !srv?.server.listening; i += 1) await new Promise((r) => setTimeout(r, 10));
  const addr = srv.server.address();
  assert.equal(addr.address, '127.0.0.1', 'loopback only');
  srv.server.close();
  assert.equal((await done).code, 0);
});

test('projects, chat --wait, approvals, tasks, memory and stop-all through the CLI', async () => {
  const w = world({ realClock: true });
  const website = makeProject(w, 'website', DEMO_PROJECTS.website.files, { git: true });
  const api = makeProject(w, 'api', DEMO_PROJECTS.api.files, { git: true });
  const deps = { env: w.env, factories: scriptedFactories() };
  const run = (/** @type {string[]} */ a) => main(a, deps);

  const home = await run(['project', 'add', '--name', 'Home', '--path', w.home]);
  assert.equal(home.code, 1, 'the home directory is refused');
  const p1 = await run(['project', 'add', '--name', 'Website', '--id', 'website', '--path', website]);
  assert.equal(p1.code, 0, p1.stderr);
  assert.match(p1.stderr, /registered read-only/);
  const p2 = await run(['project', 'add', '--name', 'API', '--id', 'api', '--path', api, '--allow', 'execute=approve', '--check', 'test=npm test']);
  assert.equal(p2.code, 0, p2.stderr);
  assert.equal(JSON.parse(p2.stdout).permissions.execute, 'approve');
  assert.equal((await run(['project', 'set', 'api', 'network=allow'])).code, 1, 'network is never allowed in Phase 2');
  assert.match((await run(['access'])).stdout, /website/i);

  const c = await run(['chat', 'Review all my projects and identify the biggest technical risks.', '--wait']);
  assert.equal(c.code, 0, c.stderr);
  assert.match(c.stdout, /waiting for approvals/);
  const pending = JSON.parse((await run(['approvals'])).stdout);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].project, 'api');
  const ap = await run(['approve', pending[0].id]);
  assert.equal(ap.code, 0, ap.stderr);
  const done = await run(['run']);
  assert.match(done.stdout, /\[completed\] \(verified\)\s+Analyse/);
  const tree = (await run(['tasks'])).stdout;
  assert.equal((tree.match(/→ (architect|security-reviewer|testing)/g) ?? []).length, 6);

  const rem = await run(['remember', '--project', 'api', '--text', 'The API store is persisted by a nightly job.']);
  assert.equal(rem.code, 0, rem.stderr);
  const secret = await run(['remember', '--text', 'password: hunter2hunter2']);
  assert.equal(secret.code, 1, 'secrets are refused in memory');
  const found = JSON.parse((await run(['memory', 'nightly'])).stdout);
  assert.equal(found[0].text, 'The API store is persisted by a nightly job.');
  const corr = await run(['memory', 'correct', found[0].id, '--text', 'The API store is persisted hourly.']);
  assert.equal(corr.code, 0, corr.stderr);
  assert.equal(JSON.parse((await run(['memory', 'hourly'])).stdout)[0].text, 'The API store is persisted hourly.');

  assert.equal((await run(['project', 'remove', 'api'])).code, 1, 'removing needs --confirm');
  assert.equal((await run(['project', 'pause', 'website'])).code, 0);
  assert.equal(JSON.parse((await run(['stop-all'])).stdout).cancelled, 0);
  const prov = JSON.parse((await run(['providers'])).stdout);
  assert.ok(prov.some((/** @type {any} */ p) => p.name === 'codex' && p.enabled === false), 'Codex is off by default');
  assert.ok(prov.every((/** @type {any} */ p) => !/sk-|key=/.test(JSON.stringify(p))));
  const logs = (await run(['logs', '--type', 'approval'])).stdout;
  assert.match(logs, /approval\.decided/);
});
