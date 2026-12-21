// Schema migration, backup and restore of the central directory (real tar).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { world } from '../testing/manager-fixtures.mjs';
import { openManager } from './central.mjs';
import { SCHEMA_VERSION, backup, migrate, restore, schemaVersion, selfCheck, tarAvailable } from './maintenance.mjs';
import { scriptedFactories } from '../testing/scripted-model.mjs';

const HAS_TAR = tarAvailable();

test('migration: Phase 2 directory → schema 2, passphrase hash removed after a backup; newer schema refused', { skip: HAS_TAR ? false : 'tar missing' }, () => {
  const w = world();
  const dir = path.join(w.root, 'old-central');
  mkdirSync(path.join(dir, 'projects'), { recursive: true });
  writeFileSync(path.join(dir, 'auth.json'), '{"kdf":"scrypt"}');
  writeFileSync(path.join(dir, 'events.jsonl'), '');
  assert.equal(schemaVersion(dir), 1);
  const m = migrate(dir, { now: () => Date.parse('2026-12-20T10:00:00Z') });
  assert.deepEqual([m.from, m.to], [1, SCHEMA_VERSION]);
  assert.equal(existsSync(path.join(dir, 'auth.json')), false);
  assert.ok(m.backup && existsSync(m.backup), 'a backup was written first');
  const listed = spawnSync('tar', ['-tzf', m.backup], { encoding: 'utf8' }).stdout;
  assert.match(listed, /auth\.json/, 'the backup holds the old state');
  assert.equal(schemaVersion(dir), SCHEMA_VERSION);
  assert.deepEqual(migrate(dir).steps, [], 'idempotent');
  writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({ version: SCHEMA_VERSION + 1 }));
  assert.throws(() => migrate(dir), /newer version/);
  // A fresh directory starts at the current schema without a backup.
  const fresh = path.join(w.root, 'fresh');
  assert.equal(migrate(fresh).from, 0);
  assert.equal(schemaVersion(fresh), SCHEMA_VERSION);
});

test('backup and restore: no master key in the archive, checked before the swap, old state kept', { skip: HAS_TAR ? false : 'tar missing' }, async () => {
  const w = world();
  const mgr = openManager({ env: w.env, factories: scriptedFactories() });
  mgr.repo.record('test.marker', { n: 1 });
  writeFileSync(path.join(mgr.dir, 'master.key'), `${'ab'.repeat(32)}\n`, { mode: 0o600 });
  assert.throws(() => backup(mgr.dir, path.join(mgr.dir, 'inside.tar.gz')), /outside the central directory/);
  const out = path.join(w.root, 'backups', 'b.tar.gz');
  const b = backup(mgr.dir, out);
  assert.ok(b.bytes > 0);
  const names = spawnSync('tar', ['-tzf', out], { encoding: 'utf8' }).stdout;
  assert.ok(!names.includes('master.key'), 'the master key is never in a backup');
  assert.match(names, /schema\.json/);

  mgr.repo.record('test.after-backup', {});
  const r = restore(out, mgr.dir, { now: () => Date.parse('2026-12-20T11:00:00Z') });
  assert.ok(r.previous && existsSync(r.previous), 'the state before the restore is kept');
  assert.equal(readFileSync(path.join(mgr.dir, 'master.key'), 'utf8').trim(), 'ab'.repeat(32), 'the current master key stays');
  const after = openManager({ env: w.env, factories: scriptedFactories() });
  const types = after.repo.events().map((e) => e.type);
  assert.ok(types.includes('test.marker') && !types.includes('test.after-backup'));

  // Archives with unsafe paths or without manager data are refused before anything changes.
  const evilDir = path.join(w.root, 'evil');
  mkdirSync(path.join(evilDir, 'x'), { recursive: true });
  writeFileSync(path.join(evilDir, 'x', 'f'), 'x');
  const evil = path.join(w.root, 'evil.tar.gz');
  spawnSync('tar', ['-czf', evil, '-C', evilDir, 'x/../x/f']);
  assert.throws(() => restore(evil, mgr.dir), /unsafe path|no manager data/);
  const empty = path.join(w.root, 'empty.tar.gz');
  spawnSync('tar', ['-czf', empty, '-C', evilDir, 'x']);
  assert.throws(() => restore(empty, mgr.dir), /no manager data/);
  assert.ok(readdirSync(path.dirname(mgr.dir)).filter((n) => n.includes('.restore-')).length === 0, 'no staging directory left behind');
});

test('self-check: local mode reports what server mode still needs', async () => {
  const w = world();
  openManager({ env: w.env, factories: scriptedFactories() });
  const r = await selfCheck(w.env);
  assert.equal(r.ok, false);
  const by = Object.fromEntries(r.checks.map((c) => [c.check, c.ok]));
  assert.deepEqual([by['public origin'], by['commands only in the sandbox'], by['master key outside the data'], by.schema], [false, false, false, true]);
  const kf = path.join(w.root, 'mk');
  writeFileSync(kf, 'ab'.repeat(32), { mode: 0o644 });
  const r2 = await selfCheck({ ...w.env, NORDBRISE_PUBLIC_ORIGIN: 'https://nb.example.org', NORDBRISE_SANDBOX: 'runner', NORDBRISE_MASTER_KEY_FILE: kf });
  const by2 = Object.fromEntries(r2.checks.map((c) => [c.check, c]));
  assert.equal(by2['public origin'].ok, true);
  assert.equal(by2['commands only in the sandbox'].ok, true);
  assert.match(by2['master key outside the data'].detail, /readable by group or others/);
});

test('self-check: keys without a verified Yubico attestation are flagged', async () => {
  const w = world();
  openManager({ env: w.env, factories: scriptedFactories() });
  const { addCredential, createUser } = await import('./identity.mjs');
  const { openRepository, centralDir } = await import('./repository.mjs');
  const repo = openRepository(centralDir(w.env));
  const u = createUser(repo, { name: 'Ada', role: 'owner' }, { by: 'test' });
  const key = (/** @type {string} */ n, /** @type {string} */ attestation) => addCredential(repo, u.id, { name: n, credentialIdHex: n.repeat(8), publicKeyHex: '00', counter: 0, transports: [], capabilities: { attestation } }, { by: 'test' });
  key('aa', 'yubico-verified');
  const by = async (/** @type {any} */ env) => Object.fromEntries((await selfCheck(env)).checks.map((c) => [c.check, c]));
  let r = await by(w.env);
  assert.equal(r['every active key is a verified YubiKey'].ok, true);
  assert.equal(r['new keys only as verified YubiKeys'].ok, true);
  key('bb', 'unverified');
  r = await by(w.env);
  assert.equal(r['every active key is a verified YubiKey'].ok, false);
  assert.match(r['every active key is a verified YubiKey'].detail, /1 of 2 key\(s\).*Ada\/bb/);
});

test('self-check (server mode): master key inside the data, open projects root and a missing backup are flagged', async () => {
  const w = world();
  openManager({ env: w.env, factories: scriptedFactories() });
  const { centralDir } = await import('./repository.mjs');
  const dir = centralDir(w.env);
  const inside = path.join(dir, 'mk'); writeFileSync(inside, 'ab'.repeat(32), { mode: 0o600 });
  const projects = path.join(w.root, 'projects'); mkdirSync(projects, { mode: 0o755 });
  const env = { ...w.env, NORDBRISE_PUBLIC_ORIGIN: 'https://nb.example.org', NORDBRISE_SANDBOX: 'runner', NORDBRISE_MASTER_KEY_FILE: inside, NORDBRISE_PROJECTS_ROOT: projects };
  const by = async () => Object.fromEntries((await selfCheck(env)).checks.map((c) => [c.check, c]));
  let r = await by();
  assert.match(r['master key outside the data'].detail, /inside the data volume/);
  // A sibling whose name starts with ".." is outside; a symlink into the data volume is inside.
  const { symlinkSync } = await import('node:fs');
  const sib = path.join(path.dirname(path.dirname(dir)), '..mk'); writeFileSync(sib, 'ab'.repeat(32), { mode: 0o600 });
  assert.doesNotMatch((await selfCheck({ ...env, NORDBRISE_MASTER_KEY_FILE: sib })).checks.find((c) => c.check === 'master key outside the data').detail, /inside/);
  const link = path.join(w.root, 'mk-link'); symlinkSync(inside, link);
  assert.match((await selfCheck({ ...env, NORDBRISE_MASTER_KEY_FILE: link })).checks.find((c) => c.check === 'master key outside the data').detail, /inside the data volume/);
  assert.equal(r['projects root closed to others'].ok, false);
  assert.equal(r['recent backup'].ok, false);
  assert.equal(r['only device-bound keys'].ok, true);
  const { chmodSync } = await import('node:fs');
  chmodSync(projects, 0o770);
  mkdirSync(path.join(path.dirname(dir), 'backups'), { recursive: true });
  writeFileSync(path.join(path.dirname(dir), 'backups', 'central-latest.tar.gz'), 'x', { mode: 0o600 });
  r = await by();
  assert.equal(r['projects root closed to others'].ok, true);
  assert.equal(r['recent backup'].ok, true, r['recent backup'].detail);
});
