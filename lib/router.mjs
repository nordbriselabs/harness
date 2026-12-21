// @ts-check
/**
 * Model router: classifies a task and picks runtime, provider and model for it, with an
 * explanation and a policy-checked fallback chain. Nothing here prefers a provider by name:
 * candidates are ranked by the tier the founder gave each model in the config, by what they can
 * do, by cost class and, once there are enough runs, by measured success and speed.
 */
import { TIERS } from './config.mjs';
import { candidatePolicy } from './policy.mjs';

const DOC_FILE = /(^|\/)(README|CHANGELOG|CONTRIBUTING)[^/]*$|\.(md|mdx|txt|rst)$/i;
const ADR = /(^|\/)docs\/adr\//i;
const SECURITY_WORDS = /\b(security|vulnerab\w*|cve-\d+|xss|csrf|injection|auth\w*|crypto\w*|encrypt\w*|secret|token|sicherheit|verschlüssel\w*)\b/i;
const BUMP = /\bbump\s+\S+\s+from\s+v?(\d+)\.(\d+)\.(\d+)\S*\s+to\s+v?(\d+)\.(\d+)\.(\d+)/i;

/** @typedef {{ category: string, complexity: 'simple' | 'standard' | 'complex', fastLane: boolean, localOnly?: boolean, reasons: string[], signals?: string[] }} TaskClass */

/** @type {Record<string, string>} */
const AGENT_CATEGORY = { planner: 'architecture', implementer: 'coding', reviewer: 'review', 'security-reviewer': 'security' };
/** @type {Record<string, string>} */
const PREFIX_CATEGORY = { docs: 'docs', test: 'testing', refactor: 'refactor', fix: 'bugfix', feat: 'coding', perf: 'coding', chore: 'maintenance', build: 'maintenance', ci: 'maintenance', style: 'maintenance' };

/**
 * Intelligent task classification from what the orchestrator already knows (title, labels,
 * changed files, author). Cheap, deterministic and explainable: no model call.
 * @param {{ agent?: string, title?: string, labels?: string[], files?: string[], author?: string, category?: string }} t
 * @returns {TaskClass}
 */
export function classifyTask(t) {
  const title = t.title ?? '';
  const labels = (t.labels ?? []).map((l) => l.toLowerCase());
  const files = t.files ?? [];
  /** @type {string[]} */
  const reasons = [];
  let category = t.category ?? '';
  let fastLane = false;
  /** @type {'simple' | 'standard' | 'complex'} */
  let complexity = 'standard';

  const dependabot = t.author === 'dependabot[bot]' || /^(chore|build)\(deps(-dev)?\)/i.test(title);
  const bump = BUMP.exec(title);
  if (dependabot) {
    category = category || 'maintenance';
    if (bump && bump[1] === bump[4]) { fastLane = true; complexity = 'simple'; reasons.push('Dependabot patch/minor update'); }
    else reasons.push(bump ? 'Dependabot major update' : 'Dependabot update of unknown size');
  } else if (files.length && files.every((f) => DOC_FILE.test(f) && !ADR.test(f))) {
    category = category || 'docs';
    fastLane = true;
    complexity = 'simple';
    reasons.push('changes user docs only');
  }
  if (!category && (labels.includes('security') || SECURITY_WORDS.test(title))) { category = 'security'; reasons.push('security topic'); }
  if (!category && labels.includes('bug')) { category = 'bugfix'; reasons.push('label bug'); }
  const prefix = /^(\w+)(\([^)]*\))?!?:/.exec(title);
  if (!category && prefix && PREFIX_CATEGORY[prefix[1].toLowerCase()]) { category = PREFIX_CATEGORY[prefix[1].toLowerCase()]; reasons.push(`title prefix ${prefix[1]}:`); }
  if (!category && t.agent && AGENT_CATEGORY[t.agent]) { category = AGENT_CATEGORY[t.agent]; reasons.push(`default category of ${t.agent}`); }
  if (!category) { category = 'coding'; reasons.push('no signal, treated as coding'); }

  // An agent's own category wins for the kind of work (a reviewer reviews a fix, it does not fix it),
  // the task signals above still decide the fast lane.
  if (t.agent && AGENT_CATEGORY[t.agent] && ['review', 'security'].includes(AGENT_CATEGORY[t.agent]) && !t.category) {
    if (category !== AGENT_CATEGORY[t.agent]) reasons.push(`${t.agent} reviews it`);
    category = SECURITY_WORDS.test(title) || labels.includes('security') ? 'security' : AGENT_CATEGORY[t.agent];
  }
  if (category === 'architecture' || category === 'security') { complexity = 'complex'; fastLane = false; }
  else if (!fastLane && (files.length > 15 || labels.includes('prio'))) complexity = 'complex';
  // Every category a signal points to, whatever category won: data policy (local-only) applies to
  // all of them, so a forced or lower category cannot route sensitive work off the machine.
  /** @type {string[]} */
  const signals = [category];
  if (t.category) signals.push(t.category);
  if (labels.includes('security') || SECURITY_WORDS.test(title)) signals.push('security');
  if (labels.includes('bug')) signals.push('bugfix');
  if (prefix && PREFIX_CATEGORY[prefix[1].toLowerCase()]) signals.push(PREFIX_CATEGORY[prefix[1].toLowerCase()]);
  if (t.agent && AGENT_CATEGORY[t.agent]) signals.push(AGENT_CATEGORY[t.agent]);
  if (dependabot) signals.push('maintenance');
  return { category, complexity, fastLane, reasons, signals: [...new Set(signals)] };
}

/** @param {string} tier */
const tierIndex = (tier) => TIERS.indexOf(/** @type {any} */ (tier));

/**
 * The tier a task should get before measurement: fast lane → routing.fastLaneTier, complex →
 * strong, standard → strong unless the project prefers speed or cost; never below the agent's minTier.
 * @param {any} config @param {TaskClass} task @param {any} agentCfg
 */
export function targetTier(config, task, agentCfg) {
  const r = config.routing;
  let tier = task.fastLane || task.complexity === 'simple' ? r.fastLaneTier
    : task.complexity === 'complex' ? 'strong'
      : r.priority === 'speed' || r.priority === 'cost' ? 'balanced' : 'strong';
  const catTier = r.categories?.[task.category]?.tier;
  if (catTier) tier = catTier;
  if (agentCfg?.minTier && tierIndex(tier) < tierIndex(agentCfg.minTier)) tier = agentCfg.minTier;
  return tier;
}

const WEIGHTS = {
  balanced: { fit: 0.4, quality: 0.25, speed: 0.1, cost: 0.15, reliability: 0.1 },
  quality: { fit: 0.3, quality: 0.45, speed: 0.05, cost: 0.05, reliability: 0.15 },
  speed: { fit: 0.3, quality: 0.15, speed: 0.35, cost: 0.1, reliability: 0.1 },
  cost: { fit: 0.3, quality: 0.15, speed: 0.1, cost: 0.35, reliability: 0.1 },
};
const QUALITY_PRIOR = { fast: 0.5, balanced: 0.75, strong: 1 };
const SPEED_PRIOR = { fast: 1, balanced: 0.7, strong: 0.4 };

/** @param {any} p @param {any} m */
function costScore(p, m) {
  if (p.billing === 'free' || p.billing === 'subscription') return 1;
  if (!m.price) return 0.4; // billed, price unknown: assume expensive rather than invent a number
  const per1k = (m.price.input + m.price.output * 0.25) / 1000; // USD for ~1k in + 250 out tokens
  return Math.max(0.05, 1 - Math.min(1, per1k / 0.05));
}

/**
 * Health: a provider with 3+ consecutive failures in the last 15 minutes is treated as down.
 * @param {any} health @param {string} provider @param {number} now
 */
export function isDown(health, provider, now = Date.now()) {
  const h = health?.[provider];
  return Boolean(h && h.consecutiveFailures >= 3 && now - Date.parse(h.lastFailureAt ?? 0) < 15 * 60e3);
}

/**
 * @typedef {{ provider: string, model: string, tier: string, score: number, why: string[], excluded?: string[] }} Candidate
 */

/**
 * Picks runtime, provider and model.
 * @param {any} config
 * @param {{ agent: string, task: TaskClass, override?: { runtime?: string, provider?: string, model?: string },
 *           stats?: Map<string, any>, health?: any, capabilities?: (provider: string, model: string) => any, now?: number }} req
 */
export function route(config, req) {
  const agentCfg = config.agents[req.agent] ?? { enabled: true, runtime: 'generic', provider: 'auto', model: 'auto' };
  if (!agentCfg.enabled) throw new Error(`agent ${req.agent} is disabled in the config`);
  const task = req.task;
  const runtime = req.override?.runtime ?? agentCfg.runtime;
  /** @type {string[]} */
  const reasons = [...task.reasons.map((r) => `task: ${r}`), `task: ${task.category}, ${task.complexity}${task.fastLane ? ', fast lane' : ''}`];
  const tier = targetTier(config, task, agentCfg);
  reasons.push(`target tier ${tier}${agentCfg.minTier ? ` (agent minimum ${agentCfg.minTier})` : ''}`);

  // Pins, most specific first: task > agent > category. Provider and model come as a pair from the
  // most specific level that sets either, so levels never mix (agent model + override provider).
  const cat = config.routing.categories?.[task.category] ?? {};
  const pin = [
    { src: 'task override', provider: req.override?.provider, model: req.override?.model },
    { src: `agent ${req.agent}`, provider: agentCfg.provider !== 'auto' ? agentCfg.provider : undefined, model: agentCfg.model !== 'auto' ? agentCfg.model : undefined },
    { src: `category ${task.category}`, provider: cat.provider, model: cat.model },
  ].find((l) => l.provider || l.model) ?? { src: '', provider: undefined, model: undefined };
  const pinProvider = pin.provider;
  const pinModel = pin.model;
  const pinSource = pin.src;
  // Local-only applies when any category the task or agent touches is local-only.
  const sensitive = [task.category, agentCfg.category, ...(task.signals ?? [])].filter(Boolean);
  const localOnly = task.localOnly === true || sensitive.some((c) => config.policy.localOnlyCategories.includes(c));
  const policyTask = { category: localOnly ? sensitive.find((c) => config.policy.localOnlyCategories.includes(c)) : task.category, localOnly };

  /** @type {Candidate[]} */
  const all = [];
  for (const [pname, /** @type {any} */ p] of Object.entries(config.providers)) {
    for (const m of p.models ?? []) {
      /** @type {string[]} */
      const excluded = [];
      if (runtime === 'claude-code' && p.type !== 'claude-cli') excluded.push('the claude-code runtime runs Claude models only');
      if (pinProvider && pname !== pinProvider) excluded.push(`pinned to ${pinProvider} (${pinSource})`);
      if (pinModel && m.id !== pinModel) excluded.push(`pinned to model ${pinModel} (${pinSource})`);
      const pol = candidatePolicy(config, pname, m.id, policyTask);
      excluded.push(...pol.reasons);
      if (agentCfg.minTier && tierIndex(m.tier) < tierIndex(agentCfg.minTier)) excluded.push(`below the agent's minimum tier ${agentCfg.minTier}`);
      if (runtime === 'generic') {
        const caps = req.capabilities?.(pname, m.id);
        const tools = m.tools === false ? 'none' : caps?.tools ?? (p.type === 'claude-cli' || p.type === 'codex-cli' ? 'none' : 'native');
        const so = m.structuredOutput ?? p.structuredOutput ?? caps?.structuredOutput ?? 'schema';
        if (tools === 'none' && so === 'none') excluded.push('neither native tool calls nor structured output (the generic runtime needs one)');
      }
      all.push({ provider: pname, model: m.id, tier: m.tier, score: 0, why: [], excluded });
    }
  }
  const allowed = all.filter((c) => c.excluded?.length === 0);
  if (allowed.length === 0) {
    const pinned = pinProvider && !all.some((c) => c.provider === pinProvider && (!pinModel || c.model === pinModel))
      ? [`${pinProvider}/${pinModel ?? '*'}: ${candidatePolicy(config, pinProvider, pinModel ?? '', policyTask).reasons.join(', ') || 'no such model configured'}`] : [];
    const detail = [...pinned, ...all.map((c) => `${c.provider}/${c.model}: ${c.excluded?.join(', ')}`)].join('; ');
    throw new Error(`no allowed model for ${req.agent} (${task.category}): ${detail || 'no models configured'}`);
  }

  const now = req.now ?? Date.now();
  const up = allowed.filter((c) => !isDown(req.health, c.provider, now));
  const pool = up.length ? up : allowed;
  if (!up.length) reasons.push('every allowed provider looks down; trying anyway');
  for (const c of all) if (!pool.includes(c) && c.excluded?.length === 0) c.excluded = ['provider currently down (3+ failures in 15 min)'];

  const w = WEIGHTS[/** @type {keyof typeof WEIGHTS} */ (config.routing.priority)];
  const manual = config.routing.mode === 'manual';
  for (const c of pool) {
    const p = config.providers[c.provider];
    const m = p.models.find((/** @type {any} */ x) => x.id === c.model);
    const d = tierIndex(c.tier) - tierIndex(tier);
    const fit = d === 0 ? 1 : d > 0 ? 1 - 0.4 * d : 0.6 - 0.4 * -d;
    const st = req.stats?.get(`${c.provider}/${c.model}/${task.category}`) ?? req.stats?.get(`${c.provider}/${c.model}/*`);
    const measured = st && st.n >= config.routing.minSamples;
    const quality = measured ? st.successRate : QUALITY_PRIOR[/** @type {keyof typeof QUALITY_PRIOR} */ (c.tier)];
    let speed = SPEED_PRIOR[/** @type {keyof typeof SPEED_PRIOR} */ (c.tier)];
    if (measured && st.medianMs > 0) speed = Math.max(0.05, Math.min(1, 60_000 / (60_000 + st.medianMs)));
    const reliability = measured ? Math.max(0, st.successRate - Math.min(0.5, (st.avgRetries ?? 0) * 0.1)) : 0.9;
    const cost = costScore(p, m);
    c.score = manual ? fit : w.fit * fit + w.quality * quality + w.speed * speed + w.cost * cost + w.reliability * reliability;
    c.why.push(`tier ${c.tier}${d === 0 ? ' fits' : d > 0 ? ' above target' : ' below target'}`,
      p.billing === 'api' ? (m.price ? 'billed per token (configured price)' : 'billed per token (price unknown)') : p.billing === 'free' ? 'local, free' : 'subscription (no per-token bill)');
    c.why.push(measured ? `measured ${st.n} runs: ${Math.round(st.successRate * 100)}% success, median ${Math.round(st.medianMs / 1000)} s` : 'no measured history yet (tier prior)');
  }
  // Stable: higher score first, then config order (the founder's order of providers and models).
  const ranked = pool.map((c, i) => ({ c, i })).sort((a, b) => b.c.score - a.c.score || a.i - b.i).map((x) => x.c);
  const chosen = ranked[0];
  reasons.push(`chose ${chosen.provider}/${chosen.model}: ${chosen.why.join('; ')}`);
  if (pinProvider || pinModel) reasons.push(`pinned by ${pinSource}`);
  // No silent switch from a subscription (or local) to a per-token bill: a fallback may only go to
  // a billed API if the chosen candidate is billed per token itself.
  const billedApi = (/** @type {any} */ c) => config.providers[c.provider]?.billing === 'api';
  const eligible = ranked.slice(1).filter((c) => billedApi(chosen) || !billedApi(c));
  if (eligible.length < ranked.length - 1) reasons.push('no fallback to a per-token billed API: the chosen model is not billed per token');
  const fallbacks = config.routing.fallback.enabled ? eligible.slice(0, 3).map((c) => ({ provider: c.provider, model: c.model })) : [];
  if (fallbacks.length) reasons.push(`fallback: ${fallbacks.map((f) => `${f.provider}/${f.model}`).join(', ')} (all pass the same policy)`);
  return {
    agent: req.agent,
    runtime,
    provider: chosen.provider,
    model: chosen.model,
    tier: chosen.tier,
    // For the claude-code runtime: what to pass as `model` to the Agent tool (null: omit, session default).
    dispatchModel: runtime === 'claude-code' ? (chosen.model === 'inherit' ? null : chosen.model) : undefined,
    task: { category: task.category, complexity: task.complexity, fastLane: task.fastLane },
    reasons,
    fallbacks,
    candidates: all.map((c) => ({ provider: c.provider, model: c.model, tier: c.tier, score: Math.round(c.score * 1000) / 1000, excluded: c.excluded?.length ? c.excluded : undefined })),
  };
}
