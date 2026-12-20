// @ts-check
/**
 * Provider benchmark: the same small, verifiable tasks for every candidate. Every number in a
 * result is measured in this run; costs carry their basis (list-price-equivalent, estimate,
 * free) or stay null. Tasks:
 *   structured  structured output: extract fields, checked against the expected values
 *   tool-call   tool use: call `add` with the right arguments, report the sum
 *   code-fix    coding: fix a bug in a temp project through the real tool layer and guard; the
 *               harness then runs `node --test` itself (test pass rate)
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyError } from './providers/base.mjs';
import { runAgent } from './runtime.mjs';
import { createToolbox } from './tools.mjs';
import { quantile } from '../bin/metrics.mjs';

export const TASKS = ['structured', 'tool-call', 'code-fix'];

const SYSTEM = 'You are a careful software engineer. Be brief.';

/** The environment for the independent test run: no NODE_TEST_CONTEXT (a parent test runner would swallow the exit code). */
function cleanEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/** @param {any} provider @param {string} model */
async function structured(provider, model) {
  const r = await provider.generate({
    model, system: SYSTEM,
    messages: [{ role: 'user', content: 'Extract the person and the year from: "In 1843 Ada Lovelace published the first computer program." Return JSON.' }],
    schema: { type: 'object', properties: { person: { type: 'string' }, year: { type: 'integer' } }, required: ['person', 'year'] },
  });
  const ok = typeof r.json?.person === 'string' && /ada lovelace/i.test(r.json.person) && Number(r.json.year) === 1843;
  return { ok, usage: r.usage, turns: 1, toolCalls: 0, toolErrors: 0, invalidActions: 0, retries: 0 };
}

/** @param {any} provider @param {string} model */
async function toolCall(provider, model) {
  /** @type {any[]} */
  const calls = [];
  const toolbox = {
    specs: () => [{ name: 'add', description: 'Add two integers.', inputSchema: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'] } }],
    async execute(/** @type {string} */ name, /** @type {any} */ args) {
      calls.push({ name, args });
      if (name !== 'add' || !Number.isInteger(args?.a) || !Number.isInteger(args?.b)) return { ok: false, output: 'invalid call', verdict: 'denied' };
      return { ok: true, output: String(args.a + args.b), verdict: 'allowed' };
    },
  };
  const r = await runAgent({ candidates: [{ provider, model }], system: SYSTEM, toolbox, maxTurns: 6, maxRetries: 0,
    task: 'Use the add tool to compute 1234 + 4321. Then answer with the result only.' });
  const rightCall = calls.some((c) => c.name === 'add' && c.args?.a + c.args?.b === 5555);
  return { ...r, ok: r.ok && rightCall && /5555/.test(r.final) };
}

const BUGGY = `export function median(xs) {\n  const s = [...xs].sort();\n  const m = Math.floor(s.length / 2);\n  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;\n}\n`;
const TEST = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { median } from './median.mjs';\n\ntest('odd', () => assert.equal(median([3, 1, 2]), 2));\ntest('even', () => assert.equal(median([4, 1, 3, 2]), 2.5));\ntest('numbers, not strings', () => assert.equal(median([10, 9, 100]), 10));\n`;

/** @param {any} provider @param {string} model */
async function codeFix(provider, model) {
  const dir = mkdtempSync(path.join(tmpdir(), 'nordbrise-bench-'));
  try {
    writeFileSync(path.join(dir, 'median.mjs'), BUGGY);
    writeFileSync(path.join(dir, 'median.test.mjs'), TEST);
    writeFileSync(path.join(dir, 'package.json'), '{ "type": "module", "scripts": { "test": "node --test" } }\n');
    const guardDeps = { env: { HOME: process.env.HOME, HARNESS_AUTONOMOUS: '1' }, projectDir: dir, currentBranch: () => 'main', repo: () => { throw new Error('no remote'); } };
    const toolbox = createToolbox({ projectDir: dir, allowed: ['read_file', 'list_files', 'edit_file', 'write_file', 'run_command'], guardDeps, maxOutput: 6000 });
    const r = await runAgent({ candidates: [{ provider, model }], system: SYSTEM, toolbox, maxTurns: 12, maxRetries: 0,
      task: 'The tests in this project fail. Find and fix the bug in median.mjs (do not change the test). Run `npm test` to check. Finish with one sentence.' });
    let testPass = false;
    try { execFileSync(process.execPath, ['--test'], { cwd: dir, stdio: 'ignore', timeout: 60_000, env: cleanEnv() }); testPass = true; } catch { testPass = false; }
    return { ...r, ok: r.ok && testPass, testPass };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const RUNNERS = { structured, 'tool-call': toolCall, 'code-fix': codeFix };

/**
 * Runs the suite for each target. Failures are results too (with their failure kind).
 * @param {{ provider: any, model: string }[]} targets
 * @param {{ tasks?: string[], repeat?: number, record?: (r: object) => void, onProgress?: (r: object) => void }} [opts]
 */
export async function runBenchmark(targets, opts = {}) {
  const tasks = opts.tasks ?? TASKS;
  /** @type {any[]} */
  const results = [];
  for (const t of targets) {
    for (const task of tasks) {
      for (let i = 0; i < (opts.repeat ?? 1); i += 1) {
        const t0 = Date.now();
        /** @type {any} */
        let rec;
        try {
          /** @type {any} */
          const r = await RUNNERS[/** @type {keyof typeof RUNNERS} */ (task)](t.provider, t.model);
          rec = { ok: r.ok, testPass: r.testPass, turns: r.turns, toolCalls: r.toolCalls, toolErrors: r.toolErrors, invalidActions: r.invalidActions, retries: r.retries ?? 0,
            inputTokens: r.usage?.inputTokens ?? null, outputTokens: r.usage?.outputTokens ?? null, costUsd: r.usage?.costUsd ?? null, costBasis: r.usage?.costBasis ?? null };
        } catch (err) {
          const e = classifyError(err);
          rec = { ok: false, failureKind: e.kind, error: e.message.slice(0, 200) };
        }
        const full = { source: 'measured', provider: t.provider.name, model: t.model, task, category: task === 'code-fix' ? 'bugfix' : task === 'tool-call' ? 'coding' : 'research', durationMs: Date.now() - t0, ...rec };
        results.push(full);
        opts.record?.(full);
        opts.onProgress?.(full);
      }
    }
  }
  return { results, summary: summarizeBench(results) };
}

/** Per provider/model: measured figures only. @param {any[]} results */
export function summarizeBench(results) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const r of results) {
    const key = `${r.provider}/${r.model}`;
    (out[key] ??= []).push(r);
  }
  return Object.fromEntries(Object.entries(out).map(([key, rs]) => {
    const ok = rs.filter((/** @type {any} */ r) => r.ok);
    const code = rs.filter((/** @type {any} */ r) => r.task === 'code-fix');
    const calls = rs.reduce((/** @type {number} */ a, /** @type {any} */ r) => a + (r.toolCalls ?? 0), 0);
    const bad = rs.reduce((/** @type {number} */ a, /** @type {any} */ r) => a + (r.toolErrors ?? 0) + (r.invalidActions ?? 0), 0);
    const costed = rs.filter((/** @type {any} */ r) => typeof r.costUsd === 'number');
    const bases = [...new Set(costed.map((/** @type {any} */ r) => r.costBasis))];
    return [key, {
      runs: rs.length,
      successRate: Math.round((ok.length / rs.length) * 100) / 100,
      avgSeconds: Math.round(rs.reduce((/** @type {number} */ a, /** @type {any} */ r) => a + r.durationMs, 0) / rs.length / 100) / 10,
      medianSeconds: Math.round((quantile(rs.map((/** @type {any} */ r) => r.durationMs), 0.5) ?? 0) / 100) / 10,
      testPassRate: code.length ? Math.round((code.filter((/** @type {any} */ r) => r.testPass).length / code.length) * 100) / 100 : null,
      retries: rs.reduce((/** @type {number} */ a, /** @type {any} */ r) => a + (r.retries ?? 0), 0),
      toolCallReliability: calls ? Math.round(((calls - Math.min(bad, calls)) / calls) * 100) / 100 : null,
      costPerSuccessUsd: costed.length === rs.length && ok.length ? Math.round((costed.reduce((/** @type {number} */ a, /** @type {any} */ r) => a + r.costUsd, 0) / ok.length) * 10000) / 10000 : null,
      costBasis: bases.length === 1 ? bases[0] : bases.length ? 'mixed' : null,
      failures: rs.filter((/** @type {any} */ r) => !r.ok).map((/** @type {any} */ r) => `${r.task}: ${r.failureKind ?? (r.task === 'code-fix' && !r.testPass ? 'tests still fail' : 'wrong answer')}`),
    }];
  }));
}
