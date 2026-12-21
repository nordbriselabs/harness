// @ts-check
/**
 * Adapter for coding agents that run in GitHub Actions in the project's own repository:
 * Claude Code (anthropics/claude-code-action), Codex (openai/codex-action) or Gemini CLI
 * (google-github-actions/run-gemini-cli). The workflow comes from deploy/workflow-templates/ and
 * is added to the repository by a person. The agent's own credential lives as a GitHub secret in
 * that repository and never reaches the manager.
 *
 * Mapping to the uniform interface (GitHub REST only):
 *   createTask   check the workflow exists (GET actions/workflows/{file})
 *   startTask    POST actions/workflows/{file}/dispatches with inputs task_id, prompt, branch, base
 *   getTaskStatus / getTaskResult   the run whose run-name is "nordbrise <task id>"
 *   cancelTask   POST actions/runs/{id}/cancel
 *   getTaskLogs  GET actions/runs/{id}/jobs + actions/jobs/{job}/logs
 *   getArtifacts GET actions/runs/{id}/artifacts
 *   getRepositoryChanges  compare base...branch
 */

/** @type {Record<string, string>} */
export const WORKFLOW_DEFAULTS = Object.freeze({
  'github-actions-claude': 'nordbrise-claude.yml',
  'github-actions-codex': 'nordbrise-codex.yml',
  'github-actions-gemini': 'nordbrise-gemini.yml',
});

/** The run-name the templates set, so a dispatched run can be found again. @param {string} taskId */
export const runName = (taskId) => `nordbrise ${taskId}`;

/**
 * @param {{ id: string, github: import('./github.mjs').GitHub, config: Record<string, any>, now?: () => number }} o
 */
export function createWorkflowAdapter(o) {
  const now = o.now ?? Date.now;
  const workflow = () => String(o.config.workflow || WORKFLOW_DEFAULTS[o.id]);

  /** Finds (and remembers) the run of a dispatched task. @param {any} h */
  async function findRun(h) {
    if (h.runId) return o.github.run(h.repo, h.runId);
    if (!h.dispatchedAt) return null;
    const since = new Date(Date.parse(h.dispatchedAt) - 60e3).toISOString().slice(0, 19) + 'Z';
    const runs = await o.github.runs(h.repo, workflow(), { createdSince: since });
    const run = runs.find((/** @type {any} */ r) => r.display_title === runName(h.taskId) || r.name === runName(h.taskId));
    if (run) h.runId = run.id;
    return run ?? null;
  }

  /** @param {any} run @param {any} h */
  function mapStatus(run, h) {
    if (!run) return { status: h.dispatchedAt ? 'queued' : 'created', detail: h.dispatchedAt ? 'dispatched, run not visible yet' : 'not started' };
    if (run.status !== 'completed') return { status: run.status === 'in_progress' ? 'running' : 'queued', detail: run.status };
    const c = run.conclusion;
    const status = c === 'success' ? 'completed' : c === 'cancelled' ? 'cancelled' : 'failed';
    return { status, detail: `completed (${c})`, url: run.html_url ?? null };
  }

  return {
    /** @param {{ taskId: string, repo: { owner: string, name: string } }} spec */
    async createTask(spec) {
      const wf = await o.github.workflow(spec.repo, workflow());
      if (wf.state && wf.state !== 'active') throw new Error(`workflow ${workflow()} is ${wf.state}`);
      return { providerTaskId: `${workflow()}#${spec.taskId}`, workflow: workflow() };
    },
    /** @param {any} h */
    async startTask(h) {
      await o.github.dispatch(h.repo, workflow(), h.workflowRef ?? h.baseBranch, { task_id: h.taskId, prompt: String(h.prompt).slice(0, 60_000), branch: h.branch, base: h.baseBranch });
      return { ...h, started: true, dispatchedAt: new Date(now()).toISOString() };
    },
    /** @param {any} h */
    async getTaskStatus(h) {
      const run = await findRun(h);
      return { ...mapStatus(run, h), runId: run?.id ?? null };
    },
    /** @param {any} h */
    async getTaskResult(h) {
      const run = await findRun(h);
      const st = mapStatus(run, h);
      if (!run) return { status: st.status, summary: '' };
      const jobs = await o.github.jobs(h.repo, run.id);
      const lines = jobs.map((/** @type {any} */ j) => `${j.name}: ${j.conclusion ?? j.status}`);
      return { status: st.status, summary: `GitHub Actions run ${run.id}: ${run.conclusion ?? run.status}\n${lines.join('\n')}` };
    },
    /** @param {any} h */
    async cancelTask(h) {
      const run = await findRun(h);
      if (!run) return { cancelled: false, detail: 'no run found yet; try again in a moment' };
      if (run.status === 'completed') return { cancelled: false, detail: 'the run has already finished' };
      await o.github.cancelRun(h.repo, run.id);
      return { cancelled: true, detail: `cancel requested for run ${run.id}` };
    },
    /** @param {any} h */
    async getTaskLogs(h) {
      const run = await findRun(h);
      if (!run) return { lines: [], next: null };
      const jobs = await o.github.jobs(h.repo, run.id);
      /** @type {{ at: string | null, kind: string, text: string }[]} */
      const lines = [];
      for (const j of jobs.slice(0, 5)) {
        let text = '';
        try { text = await o.github.jobLog(h.repo, j.id); } catch (e) { text = `(log not available: ${e instanceof Error ? e.message : e})`; }
        for (const l of text.split('\n').slice(-400)) if (l.trim()) lines.push({ at: null, kind: j.name, text: l.slice(0, 2000) });
      }
      return { lines, next: null };
    },
    /** @param {any} h */
    async getArtifacts(h) {
      const run = await findRun(h);
      if (!run) return [];
      return (await o.github.artifacts(h.repo, run.id)).map((/** @type {any} */ a) => ({ id: String(a.id), name: a.name, sizeBytes: a.size_in_bytes ?? null, createdAt: a.created_at ?? null }));
    },
    /** @param {any} h */
    async getRepositoryChanges(h) {
      return o.github.compare(h.repo, h.baseBranch, h.branch);
    },
  };
}
