// @ts-check
/**
 * Encrypted store for provider credentials (API keys, GitHub tokens) on the manager server.
 *
 * - AES-256-GCM (node:crypto), a fresh 96-bit IV per value, the secret's name as additional
 *   authenticated data (a ciphertext cannot be moved to another name). Stored as hex.
 * - The master key comes from NORDBRISE_MASTER_KEY_FILE (a Docker secret, outside the data
 *   volume, so backups of the data never contain it) or, in local mode, from `master.key` in the
 *   central directory (created once, 0600).
 * - Write-only through the Control Center: the owner sets or deletes a value after a step-up;
 *   no route ever returns a value. Only adapters read values, and every value read is
 *   registered for redaction (it is replaced in logs, events and responses).
 * - Values never go into agent prompts: adapters put them into HTTP headers only.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { registerSecret } from '../providers/base.mjs';

/** @typedef {import('./repository.mjs').Repository} Repository */

const NAME = /^[a-z][a-z0-9_]{2,40}$/;

/** Secrets the integrations know (others can be stored, but nothing reads them). */
export const KNOWN_SECRETS = Object.freeze({
  github_token: 'GitHub: fein-granularer Token, nur die freigegebenen Repositories (Contents, Pull requests, Actions: read/write)',
  anthropic_api_key: 'Anthropic API (Claude Managed Agents, abgerechnet)',
  managed_agents_github_token: 'GitHub-Token NUR für Managed-Agents-Sitzungen (wird an Anthropic übergeben; eigenes Token, nur Contents read/write auf die freigegebenen Repositories)',
  openai_api_key: 'OpenAI API (abgerechnet)',
  gemini_api_key: 'Google Gemini API',
  xai_api_key: 'xAI API (abgerechnet)',
  deepseek_api_key: 'DeepSeek API (abgerechnet)',
});

/**
 * @param {string} dir central directory
 * @param {Record<string, string | undefined>} env
 * @returns {Buffer}
 */
export function masterKey(dir, env) {
  const file = env.NORDBRISE_MASTER_KEY_FILE;
  if (file) {
    const raw = readFileSync(file, 'utf8').trim();
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (key.length !== 32) throw new Error('NORDBRISE_MASTER_KEY_FILE must hold 32 bytes (64 hex characters or base64)');
    return key;
  }
  const local = path.join(dir, 'master.key');
  if (!existsSync(local)) writeFileSync(local, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  return Buffer.from(readFileSync(local, 'utf8').trim(), 'hex');
}

/**
 * @param {{ repo: Repository, key: Buffer }} o
 */
export function createSecrets(o) {
  if (o.key.length !== 32) throw new Error('the master key must be 32 bytes');
  const col = () => o.repo.collection('secrets');
  const idOf = (/** @type {string} */ name) => `sec_${name}`.replace(/_/g, '-').slice(0, 64);

  return {
    /** Sets or replaces a value. @param {string} name @param {string} value @param {{ by: string }} who */
    set(name, value, who) {
      if (!NAME.test(String(name))) throw new Error('secret names are 3–41 characters: a–z, 0–9, _');
      const v = String(value ?? '');
      if (v.length < 8 || v.length > 4096 || /\s/.test(v)) throw new Error('the value must be 8–4096 characters without whitespace');
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', o.key, iv);
      c.setAAD(Buffer.from(name));
      const ct = Buffer.concat([c.update(v, 'utf8'), c.final()]);
      const rec = { id: idOf(name), name, ivHex: iv.toString('hex'), tagHex: c.getAuthTag().toString('hex'), dataHex: ct.toString('hex'), setBy: who.by, length: v.length };
      const cur = col().get(rec.id);
      if (cur) col().update(rec.id, () => rec); else col().create(rec);
      registerSecret(v);
      o.repo.record('security.secret.set', { name, by: who.by, replaced: Boolean(cur) });
      return { name, set: true };
    },
    /** Reads a value (adapters only). @param {string} name @returns {string | null} */
    get(name) {
      if (!NAME.test(String(name))) return null;
      const rec = col().get(idOf(name));
      if (!rec) return null;
      const d = createDecipheriv('aes-256-gcm', o.key, Buffer.from(rec.ivHex, 'hex'));
      d.setAAD(Buffer.from(name));
      d.setAuthTag(Buffer.from(rec.tagHex, 'hex'));
      const v = Buffer.concat([d.update(Buffer.from(rec.dataHex, 'hex')), d.final()]).toString('utf8');
      registerSecret(v);
      return v;
    },
    /** @param {string} name */
    has(name) { return NAME.test(String(name)) && Boolean(col().get(idOf(name))); },
    /** @param {string} name @param {{ by: string }} who */
    remove(name, who) {
      if (!this.has(name)) return false;
      col().remove(idOf(name));
      o.repo.record('security.secret.removed', { name, by: who.by });
      return true;
    },
    /** Names, who set them and when; never values. */
    list() {
      return col().list().map((r) => ({ name: r.name, label: /** @type {any} */ (KNOWN_SECRETS)[r.name] ?? null, setBy: r.setBy, updatedAt: r.updatedAt }));
    },
  };
}

/** @typedef {ReturnType<typeof createSecrets>} Secrets */
