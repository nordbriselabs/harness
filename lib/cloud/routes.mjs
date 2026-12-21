// @ts-check
/**
 * Control Center routes for cloud agents, provider credentials and cloud settings.
 * Called by server.mjs after sign-in, CSRF and rate limits; each route checks its permission
 * (ctx.need) and critical changes need a WebAuthn step-up (ctx.stepUp).
 *
 *   GET  /api/cloud                         overview (providers, readiness, matrix, tasks)      view
 *   POST /api/cloud/tasks                   ask for a cloud task (approval follows)             cloud.run
 *   POST /api/cloud/tasks/:id/cancel        cancel                                               cloud.run
 *   POST /api/cloud/tasks/:id/merge         ask to merge its PR (approval follows)               cloud.run
 *   GET  /api/cloud/tasks/:id/logs|artifacts|changes                                             view
 *   GET  /api/admin/secrets                 names only                                           owner
 *   POST /api/admin/secrets                 set a value (write-only)                             owner + step-up secret.set
 *   POST /api/admin/secrets/:name/remove                                                         owner + step-up secret.set
 *   POST /api/admin/cloud                   enable, budgets, provider settings                   owner + step-up
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { EXECUTION_KINDS, capabilityMatrix } from './agents.mjs';
import { SETTINGS_FILE, mergeCloud, saveSettings, validateCloud } from '../manager/settings.mjs';
import { KNOWN_SECRETS } from '../manager/secrets.mjs';
import { projectScope } from '../manager/identity.mjs';

/**
 * @param {{ secrets: import('../manager/secrets.mjs').Secrets, cloud: import('./service.mjs').CloudService }} c
 * @returns {(ctx: any) => Promise<{ status?: number, body: any } | undefined>}
 */
export function cloudRoutes(c) {
  return async (ctx) => {
    const { req, url, body, need, stepUp, mgr, by, kick } = ctx;
    const parts = url.pathname.split('/').slice(2); // without "", "api"
    const GET = req.method === 'GET';
    const POST = req.method === 'POST';

    if (ctx.admin) {
      const [, a, id, action] = parts; // admin, a, id, action
      if (a === 'secrets') {
        if (GET && !id) return { body: c.secrets.list() };
        if (POST && !id) {
          const name = String(body.name ?? '');
          const value = String(body.value ?? '');
          if (!/^[a-z][a-z0-9_]{2,40}$/.test(name)) throw new Error('secret names are 3–41 characters: a–z, 0–9, _');
          stepUp('secret.set');
          return { body: c.secrets.set(name, value, { by }) };
        }
        if (POST && id && action === 'remove') { stepUp('secret.set'); return { body: { removed: c.secrets.remove(id, { by }) } }; }
      }
      if (a === 'cloud' && POST && !id) {
        const cur = mgr.settings.cloud;
        const next = mergeCloud({ ...cur, ...pick(body, ['enabled', 'maxBudgetUsdPerTask', 'maxMinutes']), providers: body.providers ? { ...cur.providers, ...body.providers } : cur.providers });
        const problems = validateCloud(next);
        if (problems.length) throw new Error(problems.join('; '));
        const costOnly = body.enabled === undefined && body.providers === undefined;
        stepUp(costOnly ? 'cost.change' : 'security.change');
        const file = path.join(mgr.dir, SETTINGS_FILE);
        const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
        saveSettings(mgr.dir, { ai: raw.ai, manager: raw.manager, cloud: next });
        mgr.settings.cloud = next;
        mgr.repo.record('security.cloud.settings', { by, enabled: next.enabled, maxBudgetUsdPerTask: next.maxBudgetUsdPerTask, maxMinutes: next.maxMinutes, providers: Object.keys(next.providers) });
        return { body: next };
      }
      return undefined;
    }

    if (parts[0] !== 'cloud') return undefined;
    const [, a, id, action] = parts;
    if (GET && !a) {
      need('view');
      return { body: { settings: mgr.settings.cloud, providers: c.cloud.providers(), matrix: capabilityMatrix(), kinds: EXECUTION_KINDS, tasks: c.cloud.list().filter((/** @type {any} */ t) => { const sc = projectScope(ctx.user); return !sc || sc.includes(t.projectId); }).slice(0, 100), knownSecrets: KNOWN_SECRETS } };
    }
    if (a !== 'tasks') return undefined;
    if (POST && !id) {
      need('cloud.run', String(body.projectId ?? ''));
      const t = c.cloud.request({ provider: String(body.provider ?? ''), projectId: String(body.projectId ?? ''), prompt: String(body.prompt ?? ''), title: body.title === undefined ? undefined : String(body.title), budgetUsd: body.budgetUsd === undefined ? undefined : Number(body.budgetUsd), by });
      return { body: t };
    }
    const t = id ? c.cloud.get(id) : null;
    if (!t) throw Object.assign(new Error('cloud task not found'), { status: 404 });
    if (POST && action === 'cancel') { need('cloud.run', t.projectId); return { body: await c.cloud.cancel(id, { by }) }; }
    if (POST && action === 'merge') { need('cloud.run', t.projectId); const r = await c.cloud.requestMerge(id, { by }); kick?.(); return { body: r }; }
    if (GET && ['logs', 'artifacts', 'changes'].includes(action)) { need('view', t.projectId); return { body: await c.cloud.inspect(id, action) }; }
    return undefined;
  };
}

/** @param {Record<string, any>} o @param {string[]} keys */
function pick(o, keys) {
  /** @type {Record<string, any>} */
  const r = {};
  for (const k of keys) if (o[k] !== undefined) r[k] = o[k];
  return r;
}
