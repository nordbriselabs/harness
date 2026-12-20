// Development run with Anthropic switched off completely (docs/ai-claude-dependencies.md).
//
// What is real here: the harness installed into a fresh project by install.mjs, the installed
// agent-run.mjs as a child process, config loading and validation, routing, fallback, the
// openai-compatible HTTP adapter, the toolbox with the guard, file edits, `node --test`, the run
// and audit logs. The child has no ANTHROPIC_* variable and no `claude` binary on PATH.
//
// What is NOT real: the model. Two loopback HTTP servers answer with scripted completions
// (a deterministic stand-in for a local model such as llama.cpp). This proves that the runtime
// path does not need Claude; it says nothing about how well any real model does the work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { install } from './install.mjs';
import { startMockServer } from '../lib/testing/http-mock.mjs';

const HARNESS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUGGY = 'export function median(xs) {\n  const s = [...xs].sort();\n  const m = Math.floor(s.length / 2);\n  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;\n}\n';
const TESTS = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { median } from './median.mjs';\n\ntest('numbers, not strings', () => assert.equal(median([10, 9, 100]), 10));\ntest('even', () => assert.equal(median([4, 1, 3, 2]), 2.5));\n";

/** Scripted completions in OpenAI chat format, chosen from the conversation so far. */
function scripted(body) {
  const tools = (body.tools ?? []).map((t) => t.function.name);
  const results = body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  const call = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id: `c${results.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const done = (content) => ({ role: 'assistant', content });
  const reviewer = !tools.includes('edit_file');
  const plan = reviewer
    ? [call('run_command', { command: 'node --test' }), done(`clean: ${/# fail 0/.test(results[0] ?? '') ? 'tests green' : 'tests red'}`)]
    : [call('read_file', { path: 'src/median.mjs' }), call('edit_file', { path: 'src/median.mjs', old_text: '[...xs].sort()', new_text: '[...xs].sort((a, b) => a - b)' }),
      call('run_command', { command: 'node --test' }), done(`fixed: ${/# fail 0/.test(results[2] ?? '') ? 'tests green' : 'tests red'}`)];
  const message = plan[Math.min(results.length, plan.length - 1)];
  return { json: { id: 'x', model: body.model, choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } } };
}

/** @param {string} cwd @param {string[]} args @param {Record<string, string>} env */
function run(cwd, args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd, env, timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
  });
}

test('a full implement-and-review round runs with Anthropic disabled, on two local OpenAI-compatible endpoints with fallback', async (t) => {
  // Endpoint A fails after its first answer (the session must continue on B with the full history).
  let aCalls = 0;
  const a = await startMockServer((req, body) => (++aCalls === 1 ? scripted(body) : { status: 503, json: { error: { message: 'overloaded' } } }));
  const b = await startMockServer((req, body) => scripted(body));
  t.after(() => Promise.all([a.close(), b.close()]));

  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'no-anthropic-')));
  const task = path.join(realpathSync(tmpdir()), `no-anthropic-task-${process.pid}.md`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.after(() => rmSync(task, { force: true }));
  // PATH of the run: a directory with only node and bash in it, so there is no claude by construction.
  const bin = path.join(dir, '.bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, path.join(bin, 'node'));
  symlinkSync(['/bin/bash', '/usr/bin/bash'].find((b) => existsSync(b)) ?? '/bin/bash', path.join(bin, 'bash'));
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, 'src/median.mjs'), BUGGY);
  writeFileSync(path.join(dir, 'src/median.test.mjs'), TESTS);
  writeFileSync(path.join(dir, 'package.json'), '{ "type": "module", "scripts": { "test": "node --test" } }\n');
  install({ harnessDir: HARNESS, projectDir: dir, version: 'a'.repeat(40) });
  const local = (url) => ({ type: 'openai-compatible', enabled: true, billing: 'free', data: 'local', baseUrl: `${url}/v1`, models: [{ id: 'scripted', tier: 'strong' }] });
  const generic = { runtime: 'generic', provider: 'auto', model: 'auto' };
  writeFileSync(path.join(dir, '.claude/harness.config.json'), JSON.stringify({
    version: 1,
    policy: { providerAllowlist: ['local-a', 'local-b'] },
    providers: { claude: { enabled: false }, 'local-a': local(a.url), 'local-b': local(b.url) },
    agents: { planner: generic, implementer: generic, reviewer: generic, 'security-reviewer': generic },
    routing: { mode: 'auto', fallback: { enabled: true, maxRetries: 1 } },
  }));
  const env = { PATH: bin, HOME: dir, HARNESS_STATE_DIR: path.join(dir, 'state') };
  assert.ok(!existsSync(path.join(bin, 'claude')), 'no claude binary on the PATH of the run');
  assert.ok(!Object.keys(env).some((k) => /ANTHROPIC|CLAUDE/.test(k)), 'no Anthropic variable in the run');
  writeFileSync(task, 'The tests in src/ fail. Fix the bug in src/median.mjs without changing the test.\n');

  const agentRun = '.claude/harness/bin/agent-run.mjs';
  const impl = await run(dir, [agentRun, 'implementer', '--task-file', task, '--json'], env);
  assert.equal(impl.code, 0, impl.stderr);
  const out = JSON.parse(impl.stdout);
  assert.equal(out.final, 'fixed: tests green', JSON.stringify(b.requests.at(-1).body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content).slice(0, 400))));
  assert.equal(out.fallbacks, 1, 'switched from the failing endpoint to the other one');
  assert.match(readFileSync(path.join(dir, 'src/median.mjs'), 'utf8'), /sort\(\(a, b\) => a - b\)/);
  assert.equal(readFileSync(path.join(dir, 'src/median.test.mjs'), 'utf8'), TESTS, 'test unchanged');

  // Session continuation: the endpoint that took over got the whole conversation, tool results included.
  const takeover = b.requests.find((r) => r.body.messages.some((m) => m.role === 'tool'));
  assert.ok(takeover, 'B received a conversation that already holds tool results');
  assert.ok(takeover.body.messages.some((m) => m.role === 'tool' && /median/.test(String(m.content))), 'the read_file result from A was carried over');

  const rev = await run(dir, [agentRun, 'reviewer', '--task-file', task, '--json'], env);
  assert.equal(rev.code, 0, rev.stderr);
  assert.equal(JSON.parse(rev.stdout).final, 'clean: tests green');

  for (const r of [...a.requests, ...b.requests]) assert.equal(r.headers.authorization, undefined, 'keyless local endpoints get no credential');
  const runs = readFileSync(path.join(dir, 'state/runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(runs.length === 4 && runs.every((x) => x.provider === 'local-a' || x.provider === 'local-b'), 'only the local endpoints ran');
  const audit = readFileSync(path.join(dir, 'state/audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(audit.map((x) => [x.agent, x.tool, x.verdict]), [
    ['implementer', 'read_file', 'allowed'], ['implementer', 'edit_file', 'allowed'], ['implementer', 'run_command', 'allowed'], ['reviewer', 'run_command', 'allowed'],
  ]);
});
