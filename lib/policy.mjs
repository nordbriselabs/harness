// @ts-check
/**
 * Data and cost policy for providers and models. Every path that sends a request (router,
 * runtime, Control Center test, benchmark) asks here first; fallback only ever moves between
 * candidates that pass. Nothing here can be relaxed by an agent: the policy comes from the
 * config file, which is a rule file.
 */

/**
 * @typedef {{ allowed: boolean, reasons: string[] }} Decision
 */

/**
 * May this provider receive requests at all?
 * @param {any} config @param {string} name @returns {Decision}
 */
export function providerPolicy(config, name) {
  const p = config.providers?.[name];
  if (!p) return { allowed: false, reasons: [`provider ${name} is not configured`] };
  /** @type {string[]} */
  const reasons = [];
  if (!p.enabled) reasons.push(`${name} is disabled`);
  if (!config.policy.providerAllowlist.includes(name)) reasons.push(`${name} is not on policy.providerAllowlist (project data may not go there)`);
  if (p.billing === 'api' && !config.policy.allowBilledApi) {
    reasons.push(`${name} is billed per token; hard limit 1 (cost is always zero) keeps policy.allowBilledApi false`);
  }
  return { allowed: reasons.length === 0, reasons };
}

/**
 * May this model of the provider be used? It must be in the provider's model list and, if the
 * policy names an allowlist for the provider, on it.
 * @param {any} config @param {string} provider @param {string} model @returns {Decision}
 */
export function modelPolicy(config, provider, model) {
  const p = config.providers?.[provider];
  /** @type {string[]} */
  const reasons = [];
  if (!p?.models?.some((/** @type {any} */ m) => m.id === model)) reasons.push(`${provider}/${model} is not in providers.${provider}.models`);
  const list = config.policy.modelAllowlist?.[provider];
  if (Array.isArray(list) && !list.includes(model)) reasons.push(`${provider}/${model} is not on policy.modelAllowlist.${provider}`);
  return { allowed: reasons.length === 0, reasons };
}

/**
 * May task data of this category go to this provider? Local-only categories never leave the machine.
 * @param {any} config @param {string} provider @param {{ category?: string, localOnly?: boolean }} task @returns {Decision}
 */
export function dataPolicy(config, provider, task) {
  const p = config.providers?.[provider];
  const localOnly = task.localOnly === true || (task.category !== undefined && config.policy.localOnlyCategories.includes(task.category));
  if (localOnly && p?.data !== 'local') return { allowed: false, reasons: [`${task.category ?? 'this task'} is local-only; ${provider} sends data off this machine`] };
  return { allowed: true, reasons: [] };
}

/**
 * Everything at once for one candidate.
 * @param {any} config @param {string} provider @param {string} model @param {{ category?: string, localOnly?: boolean }} task
 * @returns {Decision}
 */
export function candidatePolicy(config, provider, model, task) {
  const parts = [providerPolicy(config, provider), modelPolicy(config, provider, model), dataPolicy(config, provider, task)];
  const reasons = parts.flatMap((d) => d.reasons);
  return { allowed: reasons.length === 0, reasons };
}
