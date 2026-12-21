// @ts-check
/**
 * Adapter for Claude Managed Agents (Anthropic, beta). Only the documented REST endpoints:
 *   POST /v1/sessions                     createTask  (repository checkout of the task branch, budget)
 *   POST /v1/sessions/{id}/events         startTask (user.message), cancelTask (user.interrupt)
 *   GET  /v1/sessions/{id}                getTaskStatus
 *   GET  /v1/sessions/{id}/events         getTaskResult, getTaskLogs (paginated: page / next_page)
 *   GET  /v1/files?scope_id={id}          getArtifacts
 * The agent and the environment are created once by the owner (Console or `ant apply`); their ids
 * are settings. The API key goes only into the x-api-key header; the repository token goes to
 * Anthropic's git proxy (never into the container) and is a separate, narrow token.
 */
import { redact } from '../providers/base.mjs';

const VERSION = '2026-10-21';
const BETA = 'managed-agents-2026-04-01';

/**
 * @param {{ id: string, secrets: { get: (n: string) => string | null }, github: any, config: Record<string, any>, fetch?: typeof fetch, baseUrl?: string }} o
 */
export function createManagedAgentsAdapter(o) {
  const base = (o.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '');
  const f = o.fetch ?? fetch;

  /** @param {string} method @param {string} p @param {any} [body] @param {{ beta?: boolean }} [x] */
  async function call(method, p, body, x = {}) {
    const key = o.secrets.get('anthropic_api_key');
    if (!key) throw new Error('anthropic_api_key is not set');
    const res = await f(`${base}${p}`, {
      method,
      headers: { 'x-api-key': key, 'anthropic-version': VERSION, ...(x.beta === false ? {} : { 'anthropic-beta': BETA }), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    /** @type {any} */
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const err = new Error(`Anthropic ${method} ${p.split('?')[0]}: ${res.status} ${redact(String(data?.error?.message ?? text)).slice(0, 200)}`);
      /** @type {any} */ (err).status = res.status;
      throw err;
    }
    return data;
  }

  /** @param {any} h */
  const sid = (h) => { if (!/^[A-Za-z0-9_-]{4,128}$/.test(String(h?.providerTaskId ?? ''))) throw new Error('no provider session id'); return h.providerTaskId; };

  /** All events, following next_page (bounded). @param {string} id @param {number} [max] */
  async function events(id, max = 5) {
    /** @type {any[]} */
    const out = [];
    let page = null;
    for (let i = 0; i < max; i += 1) {
      const d = await call('GET', `/v1/sessions/${id}/events?limit=1000${page ? `&page=${encodeURIComponent(page)}` : ''}`);
      out.push(...(d?.data ?? []));
      page = d?.next_page ?? null;
      if (!page) break;
    }
    return out;
  }

  /** @param {any} e */
  const textOf = (e) => (e?.content ?? []).filter((/** @type {any} */ c) => c?.type === 'text').map((/** @type {any} */ c) => String(c.text ?? '')).join('\n');

  return {
    /**
     * @param {{ taskId: string, repo: { owner: string, name: string }, branch: string, title: string, budgetUsd: number }} spec
     */
    async createTask(spec) {
      if (!o.config.agentId || !o.config.environmentId) throw new Error('settings cloud.providers.anthropic-managed-agents.agentId and environmentId are needed');
      const ghToken = o.secrets.get('managed_agents_github_token');
      if (!ghToken) throw new Error('managed_agents_github_token is not set');
      const cents = Math.round(Number(spec.budgetUsd) * 100);
      if (!Number.isInteger(cents) || cents < 1) throw new Error('a budget in USD is required for a billed cloud task');
      const s = await call('POST', '/v1/sessions', {
        agent: o.config.agentId,
        environment_id: o.config.environmentId,
        title: spec.title.slice(0, 200),
        resources: [{ type: 'github_repository', url: `https://github.com/${spec.repo.owner}/${spec.repo.name}`, authorization_token: ghToken, checkout: { type: 'branch', name: spec.branch } }],
        budget: { type: 'limit', max_list_cost: { amount: String(cents), currency: 'USD' } },
        metadata: { nordbrise_task: spec.taskId },
      });
      return { providerTaskId: s.id, providerStatus: s.status ?? 'idle' };
    },
    /** @param {any} h */
    async startTask(h) {
      await call('POST', `/v1/sessions/${sid(h)}/events`, { events: [{ type: 'user.message', content: [{ type: 'text', text: String(h.prompt) }] }] });
      return { ...h, started: true };
    },
    /** @param {any} h */
    async getTaskStatus(h) {
      const s = await call('GET', `/v1/sessions/${sid(h)}`);
      const stop = s?.stop_reason?.type ?? null;
      /** @type {string} */
      let status;
      if (s.status === 'running') status = 'running';
      else if (s.status === 'rescheduling') status = 'queued';
      else if (s.status === 'terminated') status = h.cancelRequested ? 'cancelled' : 'failed';
      else if (s.status === 'idle') {
        if (!h.started) status = 'created';
        else if (stop === 'end_turn') status = h.cancelRequested ? 'cancelled' : 'completed';
        else if (stop === 'budget_reached') status = 'failed';
        else if (stop === 'requires_action') status = 'needs_input';
        else status = stop ? 'needs_input' : 'queued';
      } else status = 'queued';
      return { status, detail: `${s.status}${stop ? ` (${stop})` : ''}`, cost: s?.usage?.list_cost ?? null };
    },
    /** @param {any} h */
    async getTaskResult(h) {
      const st = await this.getTaskStatus(h);
      const msgs = (await events(sid(h))).filter((e) => e.type === 'agent.message').map(textOf).filter(Boolean);
      return { status: st.status, summary: redact(msgs.slice(-3).join('\n\n')).slice(0, 20_000) };
    },
    /** @param {any} h */
    async cancelTask(h) {
      await call('POST', `/v1/sessions/${sid(h)}/events`, { events: [{ type: 'user.interrupt' }] });
      return { cancelled: true, detail: 'interrupt sent; the session stays readable at Anthropic' };
    },
    /** @param {any} h @param {{ cursor?: string | null }} [q] */
    async getTaskLogs(h, q = {}) {
      const d = await call('GET', `/v1/sessions/${sid(h)}/events?limit=200${q.cursor ? `&page=${encodeURIComponent(q.cursor)}` : ''}`);
      const lines = (d?.data ?? []).map((/** @type {any} */ e) => ({
        at: e.processed_at ?? null, kind: String(e.type ?? 'event'),
        text: redact(e.type === 'agent.message' ? textOf(e) : e.type === 'agent.tool_use' ? `tool ${e.name ?? ''}` : e.stop_reason ? `stop: ${e.stop_reason.type}` : '').slice(0, 2000),
      }));
      return { lines, next: d?.next_page ?? null };
    },
    /** @param {any} h */
    async getArtifacts(h) {
      const d = await call('GET', `/v1/files?scope_id=${encodeURIComponent(sid(h))}`, undefined, { beta: false });
      return (d?.data ?? []).map((/** @type {any} */ x) => ({ id: x.id, name: x.filename ?? x.id, sizeBytes: x.size_bytes ?? null, createdAt: x.created_at ?? null }));
    },
    /** @param {any} h */
    async getRepositoryChanges(h) {
      return o.github.compare(h.repo, h.baseBranch, h.branch);
    },
  };
}
