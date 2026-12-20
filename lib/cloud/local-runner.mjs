// @ts-check
/**
 * Execution kind C behind the uniform cloud-agent interface: Claude CLI or Codex CLI on the
 * user's own computer through a registered local runner (lib/runner). The runner pulls the job;
 * the user's computer must be on. Results come back as runner job output; changes come back as
 * commits on the task branch (GitHub compare).
 *
 *   createTask           checks that a local runner for the project is registered
 *   startTask            queues a `cli-agent` job (prompt, repository, task branch)
 *   getTaskStatus        job status
 *   getTaskResult        the CLI's last output (untrusted, redacted)
 *   cancelTask           asks the runner to stop (it checks every 2 s)
 *   getTaskLogs          job log lines
 *   getArtifacts         not offered: the runner uploads no files; changes are commits
 *   getRepositoryChanges GitHub compare base...branch
 */

const STATUS = /** @type {Record<string, string>} */ ({ queued: 'queued', running: 'running', completed: 'completed', failed: 'failed', cancelled: 'cancelled' });

/**
 * @param {{ id: string, hub: import('../runner/hub.mjs').RunnerHub, github: import('./github.mjs').GitHub }} o
 */
export function createLocalRunnerAdapter(o) {
  const cli = o.id === 'local-runner-codex-cli' ? 'codex' : 'claude';
  /** @param {any} h */
  const job = (h) => {
    const j = h.providerTaskId ? o.hub.job(h.providerTaskId) : null;
    if (!j && h.started) throw new Error('runner job not found');
    return j;
  };
  return {
    /** @param {any} spec */
    async createTask(spec) {
      if (!o.hub) throw new Error('no runner hub');
      if (!o.hub.active('local', spec.projectId).length) throw new Error('no local runner is registered for this project');
      return { providerTaskId: null, cli };
    },
    /** @param {any} h */
    async startTask(h) {
      const j = o.hub.enqueue({ kind: 'cli-agent', runnerKind: 'local', projectId: h.projectId, by: 'cloud', payload: { cli, taskId: h.taskId, repo: `${h.repo.owner}/${h.repo.name}`, branch: h.branch, baseBranch: h.baseBranch, prompt: h.prompt, maxMinutes: h.maxMinutes } });
      return { ...h, providerTaskId: j.id, started: true };
    },
    /** @param {any} h */
    async getTaskStatus(h) {
      const j = job(h);
      if (!j) return { status: 'created', detail: 'not started' };
      return { status: STATUS[j.status] ?? 'queued', detail: j.status === 'queued' ? 'waiting for the local runner (is the computer on?)' : j.result?.error ?? j.status };
    },
    /** @param {any} h */
    async getTaskResult(h) {
      const j = job(h);
      return { status: STATUS[j?.status] ?? 'queued', summary: [j?.result?.summary, j?.result?.error ? `Fehler: ${j.result.error}` : ''].filter(Boolean).join('\n') };
    },
    /** @param {any} h */
    async cancelTask(h) {
      const j = job(h);
      if (!j) return { cancelled: false, detail: 'not started' };
      o.hub.cancel(j.id, { by: 'cloud' });
      return { cancelled: true, detail: 'the runner stops within a few seconds' };
    },
    /** @param {any} h */
    async getTaskLogs(h) {
      const j = job(h);
      return { lines: (j?.log ?? []).map((/** @type {any} */ l) => ({ at: l.at, kind: 'runner', text: l.text })), next: null };
    },
    /** @param {any} h */
    async getRepositoryChanges(h) {
      return o.github.compare(h.repo, h.baseBranch, h.branch);
    },
  };
}
