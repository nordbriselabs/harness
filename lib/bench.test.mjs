import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBenchmark, summarizeBench } from './bench.mjs';

/** A scripted model that solves every benchmark task the honest way (through the tools). */
function solver() {
  return {
    name: 'scripted',
    capabilities: () => ({ text: true, streaming: false, tools: 'native', structuredOutput: 'schema', sessions: false, usage: true, cancellation: true }),
    async generate(req) {
      const base = { text: '', toolCalls: [], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1, costUsd: null, costBasis: null }, model: req.model, durationMs: 1 };
      const last = req.messages.at(-1);
      const task = req.messages[0].content;
      if (req.schema) return { ...base, json: { person: 'Ada Lovelace', year: 1843 } };
      if (/add tool/.test(task)) return last.role === 'tool' ? { ...base, text: last.content } : { ...base, toolCalls: [{ id: '1', name: 'add', args: { a: 1234, b: 4321 } }] };
      const step = req.messages.filter((m) => m.role === 'tool').length;
      if (step === 0) return { ...base, toolCalls: [{ id: 'e', name: 'edit_file', args: { path: 'median.mjs', old_text: '[...xs].sort()', new_text: '[...xs].sort((a, b) => a - b)' } }] };
      if (step === 1) return { ...base, toolCalls: [{ id: 't', name: 'run_command', args: { command: 'npm test' } }] };
      return { ...base, text: /exit 0/.test(last.content) ? 'Fixed the numeric sort.' : `tests failed: ${last.content}` };
    },
  };
}

test('the benchmark measures a model that does the work through the real tool layer and guard', async () => {
  const records = [];
  const { results, summary } = await runBenchmark([{ provider: solver(), model: 'm' }], { record: (r) => records.push(r) });
  assert.equal(records.length, 3);
  for (const r of results) assert.equal(r.ok, true, `${r.task}: ${JSON.stringify(r)}`);
  const s = summary['scripted/m'];
  assert.equal(s.successRate, 1);
  assert.equal(s.testPassRate, 1);
  assert.equal(s.toolCallReliability, 1);
  assert.equal(s.costPerSuccessUsd, null, 'no cost data: not measurable, never invented');
  assert.ok(results.every((r) => r.source === 'measured'));
});

test('a model that does nothing fails code-fix by the independent test run', async () => {
  const lazy = { ...solver(), name: 'lazy', async generate(req) { return { text: 'done', toolCalls: [], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1, costUsd: null, costBasis: null }, model: req.model, durationMs: 1 }; } };
  const { summary } = await runBenchmark([{ provider: lazy, model: 'm' }], { tasks: ['code-fix'] });
  assert.equal(summary['lazy/m'].testPassRate, 0);
  assert.deepEqual(summary['lazy/m'].failures, ['code-fix: tests still fail']);
});

test('provider errors become failed results with their kind', async () => {
  const broken = { ...solver(), name: 'broken', async generate() { const e = new Error('x'); e.cause = { code: 'ECONNREFUSED' }; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } };
  const { results } = await runBenchmark([{ provider: broken, model: 'm' }], { tasks: ['structured'] });
  assert.equal(results[0].failureKind, 'unavailable');
  assert.equal(summarizeBench(results)['broken/m'].successRate, 0);
});
