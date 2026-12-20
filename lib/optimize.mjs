// @ts-check
/**
 * Self-optimization from measured history. Aggregates local run and benchmark records and turns
 * them into recommendations with their evidence. It never changes anything itself: a
 * recommendation is a config change the founder can apply (and undo) in the Control Center.
 * It never proposes to loosen the policy or to lower the security review.
 */
import { quantile } from '../bin/metrics.mjs';

/**
 * @typedef {{ n: number, ok: number, successRate: number, medianMs: number, p75Ms: number, avgRetries: number,
 *             toolErrorRate: number | null, costPerSuccess: number | null, costBasis: string | null }} Stats
 */

/**
 * Stats per `provider/model/category` and `provider/model/*`, from finished runs and benchmark records.
 * @param {any[]} records
 * @returns {Map<string, Stats>}
 */
export function aggregate(records) {
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const r of records) {
    if (r.event !== 'end' && r.source !== 'measured') continue;
    if (typeof r.provider !== 'string' || typeof r.model !== 'string') continue;
    for (const key of [`${r.provider}/${r.model}/${r.category ?? '*'}`, `${r.provider}/${r.model}/*`]) {
      if (!groups.has(key)) groups.set(key, []);
      const g = /** @type {any[]} */ (groups.get(key));
      if (!g.includes(r)) g.push(r);
    }
  }
  /** @type {Map<string, Stats>} */
  const out = new Map();
  for (const [key, rs] of groups) {
    const ok = rs.filter((r) => r.ok).length;
    const ms = rs.map((r) => r.durationMs).filter((x) => typeof x === 'number');
    const calls = rs.reduce((a, r) => a + (r.toolCalls ?? 0), 0);
    const errs = rs.reduce((a, r) => a + (r.toolErrors ?? 0) + (r.invalidActions ?? 0), 0);
    const costed = rs.filter((r) => typeof r.costUsd === 'number');
    const bases = [...new Set(costed.map((r) => r.costBasis))];
    out.set(key, {
      n: rs.length, ok, successRate: rs.length ? ok / rs.length : 0,
      medianMs: quantile(ms, 0.5) ?? 0, p75Ms: quantile(ms, 0.75) ?? 0,
      avgRetries: rs.reduce((a, r) => a + (r.retries ?? 0) + (r.fallbacks ?? 0), 0) / (rs.length || 1),
      toolErrorRate: calls ? errs / calls : null,
      costPerSuccess: costed.length === rs.length && ok ? costed.reduce((a, r) => a + r.costUsd, 0) / ok : null,
      costBasis: bases.length === 1 ? bases[0] : bases.length ? 'mixed' : null,
    });
  }
  return out;
}

/**
 * Splits `provider/model/category`. Provider names and categories never hold `/`, model ids may
 * (Ollama `library/qwen`), so the model is everything in between.
 * @param {string} key
 */
export function splitKey(key) {
  const first = key.indexOf('/');
  const last = key.lastIndexOf('/');
  return { provider: key.slice(0, first), model: key.slice(first + 1, last), category: key.slice(last + 1) };
}

/**
 * @param {any} config @param {Map<string, Stats>} stats
 * @param {{ routeFor?: (agent: string, category: string) => { provider: string, model: string } | null, github?: any }} [opts]
 */
export function recommend(config, stats, opts = {}) {
  const min = config.routing.minSamples;
  /** @type {{ kind: string, subject: string, message: string, evidence: string, suggestion?: { path: string, value: any } }[]} */
  const recs = [];
  const pct = (/** @type {number} */ x) => `${Math.round(x * 100)}%`;
  const sec = (/** @type {number} */ ms) => `${Math.round(ms / 1000)} s`;
  /** @type {Map<string, [string, Stats][]>} */
  const byCategory = new Map();
  for (const [key, s] of stats) {
    const { provider, model, category } = splitKey(key);
    const subject = `${provider}/${model}`;
    if (s.n < min) continue;
    if (category === '*') {
      if (s.successRate < 0.7) recs.push({ kind: 'unreliable', subject, message: `${subject} fails often`, evidence: `${s.n} runs, ${pct(s.successRate)} success` });
      if (s.avgRetries > 1) recs.push({ kind: 'retries', subject, message: `${subject} needs many retries or fallbacks`, evidence: `${s.avgRetries.toFixed(1)} per run over ${s.n} runs` });
      if (s.toolErrorRate !== null && s.toolErrorRate > 0.3) recs.push({ kind: 'tool-reliability', subject, message: `${subject} makes many failed or invalid tool calls`, evidence: `${pct(s.toolErrorRate)} of tool calls` });
      continue;
    }
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category)?.push([subject, s]);
  }
  for (const [category, list] of byCategory) {
    if (list.length < 2) continue;
    const bestOk = Math.max(...list.map(([, s]) => s.successRate));
    const good = list.filter(([, s]) => s.successRate >= bestOk - 0.05);
    const fastest = good.reduce((a, b) => (b[1].medianMs < a[1].medianMs ? b : a));
    for (const [subject, s] of list) {
      if (subject !== fastest[0] && s.medianMs > 2 * fastest[1].medianMs && s.successRate <= fastest[1].successRate) {
        recs.push({ kind: 'slow', subject, message: `${subject} is slow for ${category}`, evidence: `median ${sec(s.medianMs)} vs ${sec(fastest[1].medianMs)} for ${fastest[0]} at ${pct(fastest[1].successRate)} success` });
      }
    }
    const costed = good.filter(([, s]) => s.costPerSuccess !== null);
    if (costed.length >= 2) {
      const cheapest = costed.reduce((a, b) => (/** @type {number} */ (b[1].costPerSuccess) < /** @type {number} */ (a[1].costPerSuccess) ? b : a));
      for (const [subject, s] of costed) {
        if (subject !== cheapest[0] && /** @type {number} */ (s.costPerSuccess) > 2 * /** @type {number} */ (cheapest[1].costPerSuccess)) {
          recs.push({ kind: 'expensive', subject, message: `${subject} costs much more per successful ${category} task`, evidence: `${s.costPerSuccess?.toFixed(4)} vs ${cheapest[1].costPerSuccess?.toFixed(4)} USD (${s.costBasis}, ${cheapest[1].costBasis})` });
        }
      }
    }
    // Better assignment: agents of this category whose current pick is clearly beaten by measurement.
    for (const [agent, a] of Object.entries(config.agents)) {
      const ac = /** @type {any} */ (a);
      if (ac.category !== category || !opts.routeFor) continue;
      if (agent === 'security-reviewer') continue; // never steered by speed or cost
      const cur = opts.routeFor(agent, category);
      if (!cur) continue;
      const curStats = list.find(([subj]) => subj === `${cur.provider}/${cur.model}`)?.[1];
      const best = good.reduce((x, y) => (y[1].successRate > x[1].successRate || (y[1].successRate === x[1].successRate && y[1].medianMs < x[1].medianMs) ? y : x));
      if (!curStats || best[0] === `${cur.provider}/${cur.model}`) continue;
      if (best[1].successRate > curStats.successRate + 0.1 || (best[1].successRate >= curStats.successRate && best[1].medianMs < curStats.medianMs * 0.6)) {
        const { provider, model } = splitKey(`${best[0]}/*`);
        recs.push({
          kind: 'assignment', subject: agent,
          message: `${agent}: ${best[0]} did better on ${category} than the current ${cur.provider}/${cur.model}`,
          evidence: `${pct(best[1].successRate)} vs ${pct(curStats.successRate)} success, median ${sec(best[1].medianMs)} vs ${sec(curStats.medianMs)}`,
          suggestion: { path: `agents.${agent}`, value: { provider, model } },
        });
      }
    }
  }
  const fr = opts.github?.fixRounds;
  if (fr && typeof fr.perPr === 'number' && fr.perPr > 1) {
    recs.push({ kind: 'handoffs', subject: 'implementer → reviewer', message: 'many fix rounds per PR: reviews keep sending work back', evidence: `${fr.perPr} fix rounds per PR (GitHub)`, suggestion: { path: 'routing.categories.coding', value: { tier: 'strong' } } });
  }
  return recs;
}
