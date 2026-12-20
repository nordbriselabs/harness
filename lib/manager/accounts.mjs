// @ts-check
/**
 * Provider accounts as the user sees them: how each provider authenticates, who pays and how,
 * whether it is usable, signed in, rate limited. Subscription CLI logins, API keys and local
 * models are different mechanisms with different billing; this module never mixes them up and
 * never moves a task from a subscription to a billed API (the router only offers candidates the
 * policy allows, and billed APIs stay off while `allowBilledApi` is false).
 */
import { classifyError } from '../providers/base.mjs';
import { buildProvider, providerStates } from '../providers/index.mjs';

/** @type {Record<string, { method: string, billing: string }>} */
const MECHANISM = {
  'claude-cli': { method: 'Claude-CLI-Login (Abo)', billing: 'Claude-Abo, keine Abrechnung pro Token' },
  'codex-cli': { method: 'Codex-CLI-Login (ChatGPT-Plan)', billing: 'ChatGPT-Plan; ein API-Schlüssel-Login wird abgelehnt' },
  anthropic: { method: 'API-Schlüssel', billing: 'API, pro Token abgerechnet' },
  'openai-compatible': { method: 'API-Schlüssel', billing: 'API, pro Token abgerechnet' },
  gemini: { method: 'API-Schlüssel', billing: 'API, pro Token abgerechnet' },
  ollama: { method: 'keine (lokal)', billing: 'lokal, kostenlos' },
};

const RATE_WINDOW_MS = 15 * 60e3;

/**
 * @param {any} config the central AI config
 * @param {{ env: Record<string, string | undefined>, health: Record<string, any>, now?: number }} o
 */
export function providerAccounts(config, o) {
  const now = o.now ?? Date.now();
  return providerStates(config, { env: o.env }).map((p) => {
    const h = o.health[p.name] ?? null;
    const err = h?.lastError?.kind ?? null;
    const recentFail = h?.lastFailureAt && now - Date.parse(h.lastFailureAt) < RATE_WINDOW_MS;
    let auth = 'unchecked';
    if (p.type === 'ollama') auth = 'not-needed';
    else if (p.credential === 'missing') auth = 'missing';
    else if (h?.lastCheck?.auth) auth = h.lastCheck.auth;
    if (recentFail && (err === 'auth' || err === 'permission')) auth = 'expired-or-invalid';
    if (h?.state === 'up' && auth === 'unchecked') auth = 'ok';
    const m = MECHANISM[p.type] ?? { method: p.type, billing: p.billing };
    return {
      name: p.name, label: p.label, type: p.type, enabled: p.enabled, allowed: p.allowed, usable: p.usable && auth !== 'refused',
      reasons: p.reasons, billing: p.billing, billingNote: m.billing, authMethod: m.method, auth,
      credential: p.credential, data: p.data, models: p.models,
      health: h ? { state: h.state, consecutiveFailures: h.consecutiveFailures, lastError: h.lastError ?? null, lastOkAt: h.lastOkAt ?? null } : null,
      rateLimitedUntil: recentFail && err === 'rate_limit' ? new Date(Date.parse(h.lastFailureAt) + RATE_WINDOW_MS).toISOString() : null,
    };
  });
}

/**
 * Checks one provider's sign-in without sending project data: the adapter's own authStatus
 * (Codex) or its availability/model check. Recorded in the health store.
 * @param {any} config @param {string} name
 * @param {{ env: Record<string, string | undefined>, store: { recordHealth: (p: string, r: any) => void }, factories?: any, spawn?: any, fetch?: any }} o
 */
export async function checkAccount(config, name, o) {
  if (!config.providers[name]) throw new Error(`unknown provider ${name}`);
  try {
    const p = buildProvider(config, name, { env: o.env, factories: o.factories, spawn: o.spawn, fetch: o.fetch, requirePolicy: false });
    if (typeof p.authStatus === 'function') {
      const s = await p.authStatus();
      o.store.recordHealth(name, s.state === 'ok' ? { ok: true, check: { at: new Date().toISOString(), auth: 'ok' } } : { ok: false, kind: s.state === 'refused' ? 'policy' : 'auth', message: s.detail, check: { at: new Date().toISOString(), auth: s.state } });
      return { name, ...s };
    }
    await p.listModels({ signal: AbortSignal.timeout(30_000) });
    o.store.recordHealth(name, { ok: true, check: { at: new Date().toISOString(), auth: 'ok' } });
    return { name, state: 'ok', method: MECHANISM[config.providers[name].type]?.method ?? 'unknown', detail: 'reachable' };
  } catch (err) {
    const e = classifyError(err, name);
    const state = e.kind === 'auth' || e.kind === 'permission' ? 'expired-or-invalid' : e.kind === 'policy' ? 'refused' : 'unavailable';
    o.store.recordHealth(name, { ok: false, kind: e.kind, message: e.message, check: { at: new Date().toISOString(), auth: state } });
    return { name, state, method: MECHANISM[config.providers[name].type]?.method ?? 'unknown', detail: e.message };
  }
}
