// @ts-check
/**
 * Uniform interface for native cloud agents (execution kind A), the capability matrix of every
 * provider we looked at, and the adapter factory.
 *
 *   CloudAgent = {
 *     createTask(spec)        → handle (the provider's task id and what we need to follow it)
 *     startTask(handle)       → handle
 *     getTaskStatus(handle)   → { status: STATUS, detail }
 *     getTaskResult(handle)   → { status, summary }      (summary is untrusted text, redacted)
 *     cancelTask(handle)      → { cancelled: boolean, detail }
 *     getTaskLogs(handle, { cursor }) → { lines: [{ at, kind, text }], next }
 *     getArtifacts(handle)    → [{ id, name, sizeBytes, createdAt }]
 *     getRepositoryChanges(handle) → { aheadBy, files, commits, headSha }  (via GitHub compare)
 *   }
 *
 * An operation a provider does not offer throws UnsupportedOperation with the reason; nothing is
 * simulated. Providers without an official, server-usable interface are listed with
 * `implemented: false` and the reason, and cannot be selected.
 *
 * Sources and the state of each entry: docs/PROVIDER_INTEGRATIONS.md. No adapter was run
 * against a live provider in this phase; all are tested against mocks built from the official
 * API references (`testedLive: false`).
 */
import { createManagedAgentsAdapter } from './managed-agents.mjs';
import { createWorkflowAdapter } from './github-workflow.mjs';
import { createLocalRunnerAdapter } from './local-runner.mjs';

export const OPERATIONS = /** @type {const} */ (['createTask', 'startTask', 'getTaskStatus', 'getTaskResult', 'cancelTask', 'getTaskLogs', 'getArtifacts', 'getRepositoryChanges']);
export const STATUSES = /** @type {const} */ (['created', 'queued', 'running', 'needs_input', 'completed', 'failed', 'cancelled']);
export const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export class UnsupportedOperation extends Error {
  /** @param {string} provider @param {string} op @param {string} reason */
  constructor(provider, op, reason) {
    super(`${provider} does not support ${op}: ${reason}`);
    this.code = 'UNSUPPORTED';
    this.provider = provider;
    this.op = op;
  }
}

const ALL = (/** @type {string} */ how) => Object.fromEntries(OPERATIONS.map((op) => [op, { supported: true, how }]));
const NONE = (/** @type {string} */ reason) => Object.fromEntries(OPERATIONS.map((op) => [op, { supported: false, reason }]));

/**
 * How a provider is paid for. Every provider has exactly one class; the UI shows its label and
 * nothing ever switches a task from a subscription to an API key or back (each template and
 * adapter accepts only the credential of its own class).
 */
export const COST_CLASSES = Object.freeze({
  'claude-subscription': { label: 'Claude-Abo über die offizielle OAuth-Anmeldung', billed: false, note: 'keine Zusatzkosten; zählt gegen die Nutzungsgrenzen des Abos' },
  'anthropic-api': { label: 'Anthropic-API', billed: true, note: 'separat pro Token (und Sitzungslaufzeit) abgerechnet, nicht im Claude-Abo enthalten' },
  'openai-api': { label: 'OpenAI-API (Codex mit API-Schlüssel)', billed: true, note: 'separat pro Token abgerechnet; ein ChatGPT-Abo deckt das NICHT ab' },
  'gemini-api': { label: 'Gemini-API', billed: true, note: 'separat abgerechnet (je nach Konto mit Freikontingent)' },
  'local-cli': { label: 'Lokale CLI-Anmeldung über den lokalen Runner', billed: false, note: 'eigenes Abo auf dem eigenen Rechner; die Anmeldung verlässt den Rechner nie' },
  'not-integrable': { label: 'nicht anbindbar', billed: false, note: '–' },
});

/**
 * Every native cloud agent we considered. `implemented` = an adapter exists and can be selected.
 * `secrets` = names in the encrypted store the adapter needs. `config` = non-secret settings.
 */
export const CLOUD_AGENTS = Object.freeze({
  'anthropic-managed-agents': {
    costClass: 'anthropic-api', label: 'Claude Managed Agents (Anthropic)', vendor: 'Anthropic', implemented: true, testedLive: false,
    interface: 'REST /v1/agents, /v1/sessions, /v1/sessions/{id}/events, /v1/files (Beta-Header managed-agents-2026-04-01)',
    docs: 'https://platform.claude.com/docs/en/managed-agents/overview',
    auth: 'Anthropic-API-Schlüssel (x-api-key) + eigener fein-granularer GitHub-Token nur für das Repository (liegt bei Anthropic im Git-Proxy, nie im Container)',
    billing: 'abgerechnet: Tokens + Sitzungslaufzeit; harte Obergrenze pro Aufgabe über session.budget', billable: true,
    runsWithoutPc: true, secrets: ['anthropic_api_key', 'managed_agents_github_token'], config: ['agentId', 'environmentId'],
    // The agent holds a repository write token (in Anthropic's git proxy), so only the base
    // branch's protection stops it from pushing there: the service refuses unprotected bases.
    agentWritesRepo: true,
    operations: {
      createTask: { supported: true, how: 'POST /v1/sessions mit github_repository-Ressource (Checkout des Aufgaben-Branches) und budget' },
      startTask: { supported: true, how: 'POST /v1/sessions/{id}/events mit user.message' },
      getTaskStatus: { supported: true, how: 'GET /v1/sessions/{id}: status + stop_reason' },
      getTaskResult: { supported: true, how: 'letzte agent.message-Events' },
      cancelTask: { supported: true, how: 'user.interrupt-Event (hält den Agenten an; die Sitzung bleibt zur Einsicht bestehen)' },
      getTaskLogs: { supported: true, how: 'GET /v1/sessions/{id}/events (paginiert)' },
      getArtifacts: { supported: true, how: 'GET /v1/files?scope_id={session}' },
      getRepositoryChanges: { supported: true, how: 'GitHub-Vergleich Basis…Aufgaben-Branch' },
    },
    limits: ['Beta-API', 'Basis-Branch muss geschützt sein (Pull Request Pflicht), sonst startet keine Aufgabe', 'Pull Requests erstellt die Zentrale selbst (kein GitHub-MCP im Agenten nötig)', 'Ratenlimits: 300 Erstellungen/min, 600 sonstige/min pro Organisation'],
  },
  'github-actions-claude': {
    costClass: 'claude-subscription', label: 'Claude Code in GitHub Actions (anthropics/claude-code-action)', vendor: 'Anthropic / GitHub', implemented: true, testedLive: false,
    interface: 'GitHub REST: workflow_dispatch, Actions runs/jobs/logs/artifacts, compare',
    docs: 'https://github.com/anthropics/claude-code-action',
    auth: 'GitHub-Token der Zentrale (nur Dispatch/Status). Der Claude-Zugang liegt als GitHub-Secret im Repository (nur CLAUDE_CODE_OAUTH_TOKEN aus dem eigenen Abo; bewusst kein API-Schlüssel, damit nie still abgerechnet wird) und erreicht die Zentrale nie',
    billing: 'Claude-Abo (offizieller OAuth-Token, zählt gegen die Abo-Grenzen); Actions-Minuten (öffentliche Repos frei, private: Freikontingent)', billable: false,
    runsWithoutPc: true, secrets: ['github_token'], config: [], optionalConfig: ['workflow'],
    operations: { ...ALL('GitHub Actions REST') },
    limits: ['Workflow-Datei muss im Repository liegen (Vorlage: deploy/workflow-templates/nordbrise-claude.yml)', 'Kostenobergrenze nur als Laufzeitgrenze (timeout-minutes, Abbruch durch die Zentrale)'],
  },
  'github-actions-codex': {
    costClass: 'openai-api', label: 'Codex in GitHub Actions (openai/codex-action)', vendor: 'OpenAI / GitHub', implemented: true, testedLive: false,
    interface: 'GitHub REST: workflow_dispatch, Actions runs/jobs/logs/artifacts, compare',
    docs: 'https://github.com/openai/codex-action',
    auth: 'GitHub-Token der Zentrale; OPENAI_API_KEY als GitHub-Secret im Repository',
    billing: 'OpenAI-API-Schlüssel nötig, separat abgerechnet – NICHT durch ein ChatGPT-Abo abgedeckt; Actions-Minuten', billable: true,
    runsWithoutPc: true, secrets: ['github_token'], config: [], optionalConfig: ['workflow'],
    operations: { ...ALL('GitHub Actions REST') },
    limits: ['Codex läuft im GitHub-Runner (nicht Codex Cloud)', 'Vorlage: deploy/workflow-templates/nordbrise-codex.yml'],
  },
  'github-actions-gemini': {
    costClass: 'gemini-api', label: 'Gemini CLI in GitHub Actions (google-github-actions/run-gemini-cli)', vendor: 'Google / GitHub', implemented: true, testedLive: false,
    interface: 'GitHub REST: workflow_dispatch, Actions runs/jobs/logs/artifacts, compare',
    docs: 'https://github.com/google-github-actions/run-gemini-cli',
    auth: 'GitHub-Token der Zentrale; GEMINI_API_KEY als GitHub-Secret im Repository',
    billing: 'Gemini API (Freikontingent möglich, sonst abgerechnet); Actions-Minuten', billable: true,
    runsWithoutPc: true, secrets: ['github_token'], config: [], optionalConfig: ['workflow'],
    operations: { ...ALL('GitHub Actions REST') },
    limits: ['Vorlage: deploy/workflow-templates/nordbrise-gemini.yml'],
  },
  'local-runner-claude-cli': {
    costClass: 'local-cli', label: 'Claude Code CLI auf dem eigenen Rechner (lokaler Runner)', vendor: 'Anthropic', implemented: true, testedLive: false, kind: 'C',
    interface: 'NORDbrise-Runner-Protokoll (ausgehend vom eigenen Rechner) + `claude -p` im Git-Worktree',
    docs: 'https://code.claude.com/docs/en/headless',
    auth: 'eigene Claude-Anmeldung auf dem eigenen Rechner (bleibt dort); Runner: Ed25519-Schlüssel + 10-Minuten-Token',
    billing: 'Claude-Abo des Nutzers (keine Zusatzkosten über die Zentrale)', billable: false,
    runsWithoutPc: false, secrets: ['github_token'], config: [], needsRunner: 'local',
    operations: {
      createTask: { supported: true, how: 'prüft, dass ein lokaler Runner für das Projekt registriert ist' },
      startTask: { supported: true, how: 'Runner-Auftrag cli-agent (der Runner holt ihn ab)' },
      getTaskStatus: { supported: true, how: 'Status des Runner-Auftrags' },
      getTaskResult: { supported: true, how: 'letzte Ausgabe der CLI' },
      cancelTask: { supported: true, how: 'Abbruchwunsch; der Runner prüft alle 2 s' },
      getTaskLogs: { supported: true, how: 'Logzeilen des Runners' },
      getArtifacts: { supported: false, reason: 'der lokale Runner lädt keine Dateien hoch; Ergebnisse sind Commits auf dem Aufgaben-Branch' },
      getRepositoryChanges: { supported: true, how: 'GitHub-Vergleich Basis…Aufgaben-Branch' },
    },
    limits: ['Rechner muss eingeschaltet sein und der Runner laufen', 'nur ausdrücklich freigegebene Repositories (allow-repo)', 'Agent nur mit Dateiwerkzeugen, keine Shell'],
  },
  'local-runner-codex-cli': {
    costClass: 'local-cli', label: 'Codex CLI auf dem eigenen Rechner (lokaler Runner)', vendor: 'OpenAI', implemented: true, testedLive: false, kind: 'C',
    interface: 'NORDbrise-Runner-Protokoll (ausgehend vom eigenen Rechner) + `codex exec` im Git-Worktree',
    docs: 'https://developers.openai.com/codex/cli',
    auth: 'eigene Codex-/ChatGPT-Anmeldung auf dem eigenen Rechner (bleibt dort); Runner: Ed25519-Schlüssel + 10-Minuten-Token',
    billing: 'ChatGPT-Abo bzw. eigener OpenAI-Zugang des Nutzers (keine Zusatzkosten über die Zentrale)', billable: false,
    runsWithoutPc: false, secrets: ['github_token'], config: [], needsRunner: 'local',
    operations: {
      createTask: { supported: true, how: 'prüft, dass ein lokaler Runner für das Projekt registriert ist' },
      startTask: { supported: true, how: 'Runner-Auftrag cli-agent (der Runner holt ihn ab)' },
      getTaskStatus: { supported: true, how: 'Status des Runner-Auftrags' },
      getTaskResult: { supported: true, how: 'letzte Ausgabe der CLI' },
      cancelTask: { supported: true, how: 'Abbruchwunsch; der Runner prüft alle 2 s' },
      getTaskLogs: { supported: true, how: 'Logzeilen des Runners' },
      getArtifacts: { supported: false, reason: 'der lokale Runner lädt keine Dateien hoch; Ergebnisse sind Commits auf dem Aufgaben-Branch' },
      getRepositoryChanges: { supported: true, how: 'GitHub-Vergleich Basis…Aufgaben-Branch' },
    },
    limits: ['Rechner muss eingeschaltet sein und der Runner laufen', 'nur ausdrücklich freigegebene Repositories (allow-repo)', 'Codex-Sandbox workspace-write'],
  },
  'github-copilot-agent': {
    costClass: 'not-integrable', label: 'GitHub Copilot Coding Agent', vendor: 'GitHub', implemented: false, testedLive: false,
    interface: 'Issue-Zuweisung an Copilot bzw. Agent-Tasks-REST-API (Public Preview)', docs: 'https://docs.github.com/en/copilot/concepts/agents/coding-agent',
    auth: 'nur Benutzer-Token mit Copilot-Lizenz', billing: 'Copilot-Abo + Premium-Requests', billable: true, runsWithoutPc: true, secrets: [], config: [],
    operations: { ...NONE('Agent-Tasks-API ist Public Preview ohne Abbruch-Endpunkt und nur mit Benutzer-Token; wird angebunden, sobald sie stabil ist und live geprüft werden kann') },
    limits: ['Workaround ohne API: Issue im GitHub-UI Copilot zuweisen; die Zentrale sieht den PR dann über die GitHub-Übergabeschicht'],
  },
  'openai-codex-cloud': {
    costClass: 'not-integrable', label: 'OpenAI Codex Cloud', vendor: 'OpenAI', implemented: false, testedLive: false,
    interface: 'keine öffentliche API; nur ChatGPT-Weboberfläche und `codex cloud` mit ChatGPT-Anmeldung', docs: 'https://developers.openai.com/codex/cloud',
    auth: 'ChatGPT-Konto-Anmeldung', billing: 'ChatGPT-Abo', billable: false, runsWithoutPc: true, secrets: [], config: [],
    operations: { ...NONE('keine offizielle Server-Schnittstelle; die ChatGPT-Anmeldung auf den Server zu kopieren ist verboten (Abo-Zugangsdaten)') },
    limits: ['Nutzbar nur über den lokalen Runner auf dem eigenen Rechner (Codex CLI)'],
  },
  'claude-code-web': {
    costClass: 'not-integrable', label: 'Claude Code im Web (claude.ai/code)', vendor: 'Anthropic', implemented: false, testedLive: false,
    interface: 'keine öffentliche Aufgaben-API (Status, Abbruch, Logs fehlen)', docs: 'https://code.claude.com/docs/en/claude-code-on-the-web',
    auth: 'claude.ai-Konto', billing: 'Claude-Abo', billable: false, runsWithoutPc: true, secrets: [], config: [],
    operations: { ...NONE('keine dokumentierte Schnittstelle zum Anlegen, Verfolgen und Abbrechen von Sitzungen; Browser-Automatisierung und Session-Cookies sind ausgeschlossen') },
    limits: ['Gleiches Modell im Abo serverseitig: Claude Code in GitHub Actions mit CLAUDE_CODE_OAUTH_TOKEN'],
  },
  'google-jules': {
    costClass: 'not-integrable', label: 'Google Jules', vendor: 'Google', implemented: false, testedLive: false,
    interface: 'eingestellt', docs: 'https://jules.google', auth: '–', billing: '–', billable: false, runsWithoutPc: false, secrets: [], config: [],
    operations: { ...NONE('Dienst eingestellt (keine neuen Sitzungen seit 11.11.2026)') },
    limits: [],
  },
});

/**
 * The three execution kinds and what runs where. Kind B reuses the Phase 1 provider layer; kind
 * C is the user's own computer through the runner protocol.
 */
export const EXECUTION_KINDS = Object.freeze({
  A: { label: 'Native Cloud-Agenten', where: 'beim Anbieter (Anthropic, GitHub Actions)', pcNeeded: false, providers: Object.keys(CLOUD_AGENTS).filter((id) => !id.startsWith('local-runner-')) },
  B: { label: 'API-basierte Agenten', where: 'Zentrale auf dem VPS ruft die Modell-API; Werkzeuge laufen im Sandbox-Runner', pcNeeded: false, providers: ['anthropic', 'openai', 'google', 'xai', 'deepseek', 'ollama'] },
  C: { label: 'Lokaler Runner (optional)', where: 'eigener Rechner, verbindet sich ausgehend mit der Zentrale; nutzt dort Claude CLI / Codex CLI mit den eigenen Anmeldungen', pcNeeded: true, providers: ['local-runner-claude-cli', 'local-runner-codex-cli'] },
});

/** The matrix for UI and docs. */
export function capabilityMatrix() {
  return Object.entries(CLOUD_AGENTS).map(([id, d]) => ({ id, ...d }));
}

/**
 * @param {string} id
 * @param {{ secrets: { get: (n: string) => string | null }, github: import('./github.mjs').GitHub, config: Record<string, any>, fetch?: typeof fetch, baseUrl?: string, now?: () => number, hub?: any }} deps
 */
export function createCloudAgent(id, deps) {
  const d = /** @type {any} */ (CLOUD_AGENTS)[id];
  if (!d) throw new Error(`unknown cloud agent ${id}`);
  if (!d.implemented) throw new UnsupportedOperation(id, 'createTask', Object.values(d.operations)[0].reason);
  /** @type {any} */
  const impl = id === 'anthropic-managed-agents' ? createManagedAgentsAdapter({ ...deps, id })
    : d.needsRunner ? createLocalRunnerAdapter({ id, hub: deps.hub, github: deps.github })
      : createWorkflowAdapter({ ...deps, id });
  /** @type {any} */
  const agent = { id, descriptor: d };
  for (const op of OPERATIONS) {
    agent[op] = d.operations[op].supported && typeof impl[op] === 'function'
      ? impl[op]
      : async () => { throw new UnsupportedOperation(id, op, d.operations[op].reason ?? 'not offered'); };
  }
  return agent;
}

/**
 * What is missing before a provider can run: secrets, settings, a registered runner.
 * @param {string} id @param {{ has: (n: string) => boolean }} secrets @param {Record<string, any>} config
 * @param {{ hub?: any, projectId?: string }} [x]
 */
export function readiness(id, secrets, config, x = {}) {
  const d = /** @type {any} */ (CLOUD_AGENTS)[id];
  if (!d) return { ready: false, missing: ['unknown provider'] };
  if (!d.implemented) return { ready: false, missing: ['not integrable (see reason)'] };
  const missing = [...d.secrets.filter((/** @type {string} */ s) => !secrets.has(s)).map((/** @type {string} */ s) => `secret ${s}`), ...d.config.filter((/** @type {string} */ k) => !config?.[k]).map((/** @type {string} */ k) => `setting ${k}`)];
  if (d.needsRunner && !x.hub?.active(d.needsRunner, x.projectId).length) missing.push(`registered ${d.needsRunner} runner${x.projectId ? ` for project ${x.projectId}` : ''}`);
  return { ready: missing.length === 0, missing };
}
