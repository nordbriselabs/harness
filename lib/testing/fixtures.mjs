// Shared fixtures for the AI layer tests (not vendored: lib/testing/ is skipped by install.mjs).
import { cpSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HARNESS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A temp project with the vendored agents and its own state dir. */
export function tempProject() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cc-')));
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  cpSync(path.join(HARNESS, 'agents'), path.join(dir, '.claude/agents'), { recursive: true });
  return { dir, env: { HOME: dir, HARNESS_STATE_DIR: path.join(dir, 'state'), PATH: process.env.PATH } };
}

/** A fake model that answers every capability test correctly. */
export const goodModel = (name) => ({
  name, type: 'claude-cli', billing: 'subscription', data: 'external',
  capabilities: () => ({ text: true, streaming: true, tools: 'none', structuredOutput: 'schema', sessions: false, usage: true, cancellation: true }),
  async generate(req) {
    const base = { text: '', toolCalls: [], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1, costUsd: null, costBasis: null }, model: req.model, durationMs: 1 };
    const task = req.messages[0].content;
    if (/echo tool/.test(task)) {
      const last = req.messages.at(-1);
      return { ...base, json: last.role === 'user' && last.content.startsWith('Tool result') ? { action: 'final', answer: 'nordbrise' } : { action: 'tool', tool: 'echo', args: { word: 'nordbrise' } } };
    }
    if (req.schema) return { ...base, json: { x: 7 } };
    return { ...base, text: 'pong' };
  },
  async *stream(req) { yield { type: 'text', text: '1 2' }; yield { type: 'done', result: await this.generate(req) }; },
  async listModels() { return [{ id: 'inherit' }]; },
});

