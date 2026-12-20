// @ts-check
/**
 * Operations of the NORDbrise AI Control Center, shared by the CLI and the local web UI
 * (bin/ai.mjs). Reads the real config, the real provider adapters and the local state; writes
 * only the config file and only outside autonomous runs. Never returns a credential value.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate, recommend } from './optimize.mjs';
import { AGENTS, CATEGORIES, PRIORITIES, TIERS, loadConfig, saveConfig, mergeConfig, validateConfig } from './config.mjs';
import { buildProvider, providerStates } from './providers/index.mjs';
import { classifyError } from './providers/base.mjs';
import { classifyTask, route } from './router.mjs';
import { RUNTIME_INFO, loadAgent, runAgent } from './runtime.mjs';
import { openStore, stateDir } from './store.mjs';
import { agentToolNames } from './tools.mjs';
import { summarizeBench } from './bench.mjs';

/**
 * @param {string} projectDir
 * @param {{ env?: Record<string, string | undefined>, fetch?: typeof fetch, spawn?: any, readFile?: any, factories?: any }} [deps]
 */
export function openContext(projectDir, deps = {}) {
  const env = deps.env ?? process.env;
  const { config, file, exists, source, workingCopyDiffers } = loadConfig(projectDir, { readFile: deps.readFile, env, gitShow: deps.gitShow });
  const store = openStore(stateDir(projectDir, env));
  return { projectDir, env, config, configFile: file, configExists: exists, configSource: source, configWorkingCopyDiffers: workingCopyDiffers, store, deps };
}

/** @typedef {ReturnType<typeof openContext>} Ctx */

/** @param {Ctx} ctx @param {string} name */
export function provider(ctx, name) {
  return buildProvider(ctx.config, name, { env: ctx.env, fetch: ctx.deps.fetch, spawn: ctx.deps.spawn, readFile: ctx.deps.readFile, factories: ctx.deps.factories });
}

/** Routing stats from local history (runs and benchmarks). @param {Ctx} ctx */
export function stats(ctx) {
  return aggregate([...ctx.store.read('runs'), ...ctx.store.read('bench')]);
}

/**
 * Explains the routing decision for an agent and a task.
 * @param {Ctx} ctx
 * @param {{ agent: string, title?: string, labels?: string[], files?: string[], author?: string, category?: string, override?: any }} t
 */
export function explainRoute(ctx, t) {
  const task = classifyTask(t);
  return route(ctx.config, {
    agent: t.agent, task, override: t.override, stats: stats(ctx), health: ctx.store.health(),
    capabilities: (p, m) => { try { return provider(ctx, p).capabilities(m); } catch { return null; } },
  });
}

/**
 * Per agent: runtime and model for the normal case and for the fast lane. The orchestrator reads
 * this once per run instead of hard-coded model rules.
 * @param {Ctx} ctx
 */
export function assignments(ctx) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const [agent, a] of Object.entries(ctx.config.agents)) {
    const ac = /** @type {any} */ (a);
    if (!ac.enabled) { out[agent] = { enabled: false }; continue; }
    /** @param {any} t */
    const pick = (t) => {
      try {
        const r = explainRoute(ctx, { agent, category: ac.category, ...t });
        return { runtime: r.runtime, provider: r.provider, model: r.model, dispatchModel: r.dispatchModel ?? null };
      } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
    };
    out[agent] = { enabled: true, standard: pick({}), fastLane: pick({ files: ['README.md'] }) };
  }
  return out;
}

/** Agents found in the project (vendored) or harness source, with their tools. @param {Ctx} ctx */
export function agents(ctx) {
  /** @type {Set<string>} */
  const names = new Set([...AGENTS]);
  for (const dir of ['.claude/agents', 'agents']) {
    const d = path.join(ctx.projectDir, dir);
    if (existsSync(d)) for (const f of readdirSync(d)) if (f.endsWith('.md')) names.add(f.slice(0, -3));
  }
  // A project's own `agents/` folder is not an agent source (loadAgent): skip names only found there.
  return [...names].sort().filter((name) => AGENTS.includes(name) || existsSync(path.join(ctx.projectDir, '.claude/agents', `${name}.md`))
    || path.resolve(ctx.projectDir) === path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')).map((name) => {
    const cfg = ctx.config.agents[name] ?? null;
    try {
      const a = loadAgent(ctx.projectDir, name);
      return { name, description: a.description, file: a.file, capabilities: a.capabilities, claudeTools: a.tools, definition: a.capabilities ? 'neutral' : 'claude-code (compatibility)', tools: agentToolNames(a, cfg?.tools), config: cfg };
    } catch (e) {
      return { name, description: '', file: null, capabilities: null, claudeTools: null, definition: null, tools: [], config: cfg, error: e instanceof Error ? e.message : String(e) };
    }
  });
}

/**
 * Connectivity and model discovery (listModels). Sends no project data and costs nothing, so it
 * may also check a provider that is disabled, but never from an autonomous run.
 * @param {Ctx} ctx @param {string} name
 */
export async function checkProvider(ctx, name) {
  if (ctx.env.HARNESS_AUTONOMOUS === '1' && !ctx.config.policy.providerAllowlist.includes(name)) {
    return { name, ok: false, kind: 'policy', message: 'autonomous runs check only allowlisted providers' };
  }
  const t0 = Date.now();
  try {
    const p = buildProvider(ctx.config, name, { env: ctx.env, fetch: ctx.deps.fetch, spawn: ctx.deps.spawn, readFile: ctx.deps.readFile, factories: ctx.deps.factories, requirePolicy: false });
    const models = await p.listModels({ signal: AbortSignal.timeout(30_000) });
    const res = { name, ok: true, ms: Date.now() - t0, models: models.slice(0, 200), capabilities: p.capabilities(ctx.config.providers[name].models?.[0]?.id) };
    ctx.store.recordHealth(name, { ok: true, check: { at: new Date().toISOString(), ms: res.ms, models: models.length } });
    return res;
  } catch (err) {
    const e = classifyError(err, name);
    ctx.store.recordHealth(name, { ok: false, kind: e.kind, message: e.message });
    return { name, ok: false, ms: Date.now() - t0, kind: e.kind, message: e.message };
  }
}

/**
 * Real capability test of one model: text, structured output, tool call, streaming. Each is
 * pass, fail (with the failure kind) or unsupported. Sends small synthetic prompts only, and
 * only to providers the policy allows (a billed provider is refused while billing is off).
 * @param {Ctx} ctx @param {string} name @param {string} [model]
 */
export async function testProvider(ctx, name, model) {
  const p = provider(ctx, name);
  const m = model ?? ctx.config.providers[name].models?.[0]?.id;
  if (!m) throw new Error(`${name} lists no models; add one to providers.${name}.models`);
  const caps = p.capabilities(m);
  /** @type {Record<string, any>} */
  const results = {};
  /** @param {string} key @param {() => Promise<boolean>} fn */
  const step = async (key, fn) => {
    const t0 = Date.now();
    try { results[key] = { status: (await fn()) ? 'pass' : 'fail', ms: Date.now() - t0 }; }
    catch (err) { const e = classifyError(err, name); results[key] = { status: e.kind === 'not_supported' ? 'unsupported' : 'fail', kind: e.kind, message: e.message.slice(0, 160), ms: Date.now() - t0 }; }
  };
  await step('text', async () => /pong/i.test((await p.generate({ model: m, messages: [{ role: 'user', content: 'Reply with the single word: pong' }] })).text));
  if (caps.structuredOutput === 'none') results.structured = { status: 'unsupported' };
  else await step('structured', async () => (await p.generate({ model: m, messages: [{ role: 'user', content: 'Return x = 7 as JSON.' }], schema: { type: 'object', properties: { x: { type: 'integer' } }, required: ['x'] } })).json?.x === 7);
  await step('toolCall', async () => {
    /** @type {any[]} */
    const calls = [];
    const toolbox = { specs: () => [{ name: 'echo', description: 'Echo a word back.', inputSchema: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] } }],
      execute: async (/** @type {string} */ n, /** @type {any} */ a) => { calls.push({ n, a }); return { ok: true, output: String(a?.word ?? ''), verdict: 'allowed' }; } };
    const r = await runAgent({ candidates: [{ provider: p, model: m }], system: 'Be brief.', task: 'Call the echo tool with the word "nordbrise", then answer with the word it returned.', toolbox, maxTurns: 4, maxRetries: 0 });
    return calls.some((c) => c.n === 'echo' && c.a?.word === 'nordbrise') && /nordbrise/i.test(r.final);
  });
  if (!caps.streaming || !p.stream) results.streaming = { status: 'unsupported' };
  else await step('streaming', async () => {
    let chunks = 0; let done = null;
    for await (const ev of p.stream({ model: m, messages: [{ role: 'user', content: 'Count from 1 to 5, separated by spaces.' }] })) {
      if (ev.type === 'text') chunks += 1;
      if (ev.type === 'done') done = ev.result;
    }
    return chunks > 0 && done !== null;
  });
  const ok = Object.values(results).every((r) => r.status !== 'fail');
  ctx.store.recordHealth(name, { ok: results.text?.status === 'pass', kind: results.text?.kind, message: results.text?.message, check: { at: new Date().toISOString(), model: m, test: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.status])) } });
  return { name, model: m, mode: caps.tools === 'native' ? 'native tool calls' : 'JSON action protocol', ok, results };
}

/**
 * Monitoring view from the local run records.
 * @param {Ctx} ctx @param {{ since?: number }} [opts]
 */
export function monitor(ctx, opts = {}) {
  const runs = ctx.store.read('runs', opts);
  const ended = new Set(runs.filter((r) => r.event === 'end').map((r) => r.runId));
  const now = Date.now();
  const running = runs.filter((r) => r.event === 'start' && !ended.has(r.runId) && now - Date.parse(r.ts) < 6 * 3600e3);
  const ends = runs.filter((r) => r.event === 'end');
  /** @type {Record<string, any>} */
  const usage = {};
  for (const r of ends) {
    // Sums cover only the runs that reported the figure; *Runs says how many that are, so a partial
    // sum is never shown as the total.
    const u = (usage[`${r.provider}/${r.model}`] ??= { runs: 0, ok: 0, failed: 0, inputTokens: 0, outputTokens: 0, tokenRuns: 0, costUsd: null, costRuns: 0, costBasis: null, totalMs: 0, errors: {} });
    u.runs += 1; r.ok ? u.ok += 1 : u.failed += 1;
    u.totalMs += r.durationMs ?? 0;
    if (typeof r.inputTokens === 'number' && typeof r.outputTokens === 'number') { u.inputTokens += r.inputTokens; u.outputTokens += r.outputTokens; u.tokenRuns += 1; }
    if (typeof r.costUsd === 'number') { u.costUsd = (u.costUsd ?? 0) + r.costUsd; u.costRuns += 1; u.costBasis = u.costBasis && u.costBasis !== r.costBasis ? 'mixed' : r.costBasis; }
    if (r.failureKind) u.errors[r.failureKind] = (u.errors[r.failureKind] ?? 0) + 1;
  }
  return {
    running: running.map((r) => ({ runId: r.runId, agent: r.agent, provider: r.provider, model: r.model, since: r.ts })),
    completed: ends.filter((r) => r.ok).slice(-50).reverse(),
    failed: ends.filter((r) => !r.ok).slice(-50).reverse(),
    usage,
  };
}

/** Everything the Control Center shows, in one object without secrets. @param {Ctx} ctx */
export function snapshot(ctx) {
  const st = stats(ctx);
  const bench = ctx.store.read('bench');
  let version = null;
  for (const f of ['.claude/harness/VERSION']) {
    const p = path.join(ctx.projectDir, f);
    if (existsSync(p)) version = readFileSync(p, 'utf8').trim().slice(0, 40);
  }
  return {
    project: path.basename(ctx.projectDir),
    harnessVersion: version,
    autonomous: ctx.env.HARNESS_AUTONOMOUS === '1',
    configFile: path.relative(ctx.projectDir, ctx.configFile),
    configExists: ctx.configExists,
    configSource: ctx.configSource,
    configWorkingCopyDiffers: ctx.configWorkingCopyDiffers,
    stateDir: ctx.store.dir,
    enums: { tiers: TIERS, categories: CATEGORIES, priorities: PRIORITIES, runtimes: Object.keys(RUNTIME_INFO) },
    runtimes: RUNTIME_INFO,
    harness: ctx.config.harness,
    policy: ctx.config.policy,
    routing: ctx.config.routing,
    limits: ctx.config.limits,
    providers: providerStates(ctx.config, { env: ctx.env, readFile: ctx.deps.readFile }).map((p) => ({ ...p, health: ctx.store.health()[p.name] ?? null })),
    agents: agents(ctx),
    assignments: assignments(ctx),
    monitor: monitor(ctx),
    bench: { latest: summarizeBench(bench.slice(-200)), records: bench.length, lastAt: bench.at(-1)?.ts ?? null },
    recommendations: recommend(ctx.config, st, { routeFor: (agent, category) => { try { const r = explainRoute(ctx, { agent, category }); return { provider: r.provider, model: r.model }; } catch { return null; } } }),
  };
}

/** Config paths the Control Center may change, with their check. */
const EDITABLE = [
  /^providers\.[a-z][a-z0-9-]*\.(enabled|baseUrl|models|label|structuredOutput|timeoutMs)$/,
  /^providers\.[a-z][a-z0-9-]*$/, // add a provider (full block, validated)
  /^agents\.[a-z][a-z-]*\.(enabled|runtime|provider|model|minTier|tools|maxTurns|timeoutMs|category)$/,
  /^routing\.(mode|priority|fastLaneTier|maxCostPerTaskUsd|minSamples|fallback|categories)$/,
  /^routing\.categories\.[a-z]+$/,
  /^policy\.(allowBilledApi|providerAllowlist|modelAllowlist|localOnlyCategories)$/,
  /^limits\.(maxTurns|taskTimeoutMs|requestTimeoutMs|toolOutputChars)$/,
];

/**
 * Applies changes ({ "a.b.c": value }) to the config, validates and saves. Refused in autonomous
 * runs (saveConfig). Returns the new config.
 * @param {Ctx} ctx @param {Record<string, any>} changes
 */
export function applyChanges(ctx, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('changes must be an object of path → value');
  /** @type {any} */
  const next = mergeConfig(ctx.config, {});
  for (const [p, value] of Object.entries(changes)) {
    if (!EDITABLE.some((r) => r.test(p))) throw new Error(`${p} cannot be changed from the Control Center`);
    const keys = p.split('.');
    if (keys.some((k) => k === '__proto__' || k === 'constructor' || k === 'prototype')) throw new Error('invalid path');
    let o = next;
    for (const k of keys.slice(0, -1)) { if (o[k] === undefined) o[k] = {}; o = o[k]; }
    o[/** @type {string} */ (keys.at(-1))] = value;
  }
  const problems = validateConfig(next);
  if (problems.length) throw new Error(problems.join('; '));
  saveConfig(ctx.projectDir, next, ctx.env);
  ctx.config = next;
  return next;
}
