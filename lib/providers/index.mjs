// @ts-check
/**
 * Provider registry: builds adapters from the config and reports their state. The only place
 * that knows which adapter implements which provider type.
 */
import { resolveCredential } from '../config.mjs';
import { providerPolicy } from '../policy.mjs';
import { createAnthropic } from './anthropic.mjs';
import { ProviderError } from './base.mjs';
import { createClaudeCli } from './claude-cli.mjs';
import { createCodexCli } from './codex-cli.mjs';
import { createGemini } from './gemini.mjs';
import { createOllama } from './ollama.mjs';
import { createOpenAICompatible } from './openai-compatible.mjs';

/** @type {Record<string, (name: string, cfg: any, deps: any) => any>} */
const FACTORIES = {
  'claude-cli': createClaudeCli,
  'codex-cli': createCodexCli,
  anthropic: createAnthropic,
  'openai-compatible': createOpenAICompatible,
  gemini: createGemini,
  ollama: createOllama,
};

/** Every configured key variable, so child processes can drop all of them. @param {any} config */
export const keyVars = (config) => Object.values(config.providers).map((p) => /** @type {any} */ (p).apiKeyEnv).filter(Boolean);

/**
 * Builds the adapter for a provider. With `requirePolicy` (the default) a provider the policy
 * does not allow is refused before anything is sent.
 * @param {any} config @param {string} name
 * @param {{ env?: Record<string, string | undefined>, fetch?: typeof fetch, spawn?: any, readFile?: any, requirePolicy?: boolean, factories?: Record<string, any> }} [deps]
 */
export function buildProvider(config, name, deps = {}) {
  const cfg = config.providers[name];
  if (!cfg) throw new ProviderError('policy', `provider ${name} is not configured`, { provider: name });
  if (deps.requirePolicy !== false) {
    const d = providerPolicy(config, name);
    if (!d.allowed) throw new ProviderError('policy', d.reasons.join('; '), { provider: name });
  }
  const factory = (deps.factories ?? FACTORIES)[cfg.type];
  if (!factory) throw new ProviderError('not_supported', `no adapter for type ${cfg.type}`, { provider: name });
  const env = deps.env ?? process.env;
  const cred = resolveCredential(cfg, { env, name, readFile: deps.readFile });
  return factory(name, cfg, {
    apiKey: cred.value, fetch: deps.fetch, spawn: deps.spawn, env, keyVars: keyVars(config), timeoutMs: cfg.timeoutMs ?? config.limits.requestTimeoutMs,
  });
}

/**
 * The state of every configured provider, without secrets: enabled, allowed by policy (with
 * reasons), credential source (env/file/missing/not needed), billing and data class.
 * @param {any} config @param {{ env?: Record<string, string | undefined>, readFile?: any }} [deps]
 */
export function providerStates(config, deps = {}) {
  const env = deps.env ?? process.env;
  return Object.entries(config.providers).map(([name, /** @type {any} */ cfg]) => {
    const policy = providerPolicy(config, name);
    const cred = cfg.apiKeyEnv ? resolveCredential(cfg, { env, name, readFile: deps.readFile }).source ?? 'missing' : 'not-needed';
    const usable = policy.allowed && cred !== 'missing';
    return {
      name, type: cfg.type, label: cfg.label ?? name, enabled: cfg.enabled, billing: cfg.billing, data: cfg.data,
      baseUrl: cfg.baseUrl ?? null, apiKeyEnv: cfg.apiKeyEnv ?? null, credential: cred,
      allowed: policy.allowed, reasons: policy.reasons, usable,
      models: (cfg.models ?? []).map((/** @type {any} */ m) => ({ id: m.id, tier: m.tier, contextWindow: m.contextWindow ?? null, priced: Boolean(m.price) })),
    };
  });
}
