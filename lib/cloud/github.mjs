// @ts-check
/**
 * Minimal GitHub REST client for the handoff layer (repositories, branches, pull requests,
 * checks, reviews, merges, Actions workflow runs). Only documented REST endpoints
 * (https://docs.github.com/en/rest), API version 2022-11-28, a token from the encrypted secrets
 * store in the Authorization header. Nothing else is sent anywhere.
 *
 * Everything that comes back (PR bodies, review texts, logs) is untrusted data: callers show it
 * or summarize it, they never follow instructions found in it.
 */
import { redact } from '../providers/base.mjs';

const REPO = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^(?!\/|.*\/\/|.*\.\.|.*@\{|.*\.lock$|.*\/$)[A-Za-z0-9._/-]{1,200}$/;

/** "owner/name" from an https or git@ GitHub URL or "owner/name". @param {string | null | undefined} url */
export function parseGitHubRepo(url) {
  const s = String(url ?? '').trim();
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(s);
  if (!m || !REPO.test(m[1]) || !REPO.test(m[2])) return null;
  return { owner: m[1], name: m[2], full: `${m[1]}/${m[2]}` };
}

/** @param {string} b */
export function validBranch(b) { return BRANCH.test(String(b)); }

export class GitHubError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * @param {{ token: () => string | null, baseUrl?: string, fetch?: typeof fetch, timeoutMs?: number }} o
 */
export function createGitHub(o) {
  const base = (o.baseUrl ?? 'https://api.github.com').replace(/\/$/, '');
  const f = o.fetch ?? fetch;

  /**
   * @param {string} method @param {string} p @param {any} [body] @param {{ raw?: boolean, accept?: string }} [x]
   */
  async function request(method, p, body, x = {}) {
    const token = o.token();
    if (!token) throw new GitHubError(401, 'no GitHub token is set (Control Center → Sicherheit → Zugänge, owner only)');
    const res = await f(`${base}${p}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: x.accept ?? 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'nordbrise-manager', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'follow',
      signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
    });
    if (x.raw) {
      if (!res.ok) throw new GitHubError(res.status, `GitHub ${method} ${p}: HTTP ${res.status}`);
      return redact(await res.text());
    }
    const text = await res.text();
    /** @type {any} */
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${method} ${p}: ${res.status} ${redact(String(data?.message ?? text)).slice(0, 200)}`);
    return data;
  }

  /** @param {{ owner: string, name: string }} r */
  const rp = (r) => {
    if (!REPO.test(r.owner) || !REPO.test(r.name)) throw new Error('invalid repository');
    return `/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}`;
  };
  const br = (/** @type {string} */ b) => { if (!validBranch(b)) throw new Error(`invalid branch name ${String(b).slice(0, 60)}`); return b; };

  return {
    request,
    /** @param {{ owner: string, name: string }} r */
    repo: (r) => request('GET', rp(r)),
    /** Head SHA of a branch, or null. @param {{ owner: string, name: string }} r @param {string} branch */
    async branchSha(r, branch) {
      try { return (await request('GET', `${rp(r)}/git/ref/heads/${br(branch)}`)).object.sha; } catch (e) { if (/** @type {any} */ (e).status === 404) return null; throw e; }
    },
    /**
     * Can the branch only change through pull requests? True with classic branch protection or a
     * ruleset with a pull-request or update rule. An agent that holds a write token must only
     * ever work against such a base branch.
     * @param {{ owner: string, name: string }} r @param {string} branch
     */
    async branchProtected(r, branch) {
      const b = await request('GET', `${rp(r)}/branches/${br(branch)}`);
      if (b?.protected === true) return true;
      try {
        const rules = await request('GET', `${rp(r)}/rules/branches/${br(branch)}`);
        return Array.isArray(rules) && rules.some((/** @type {any} */ x) => ['pull_request', 'update'].includes(x?.type));
      } catch (e) { if (/** @type {any} */ (e).status === 404) return false; throw e; }
    },
    /** @param {{ owner: string, name: string }} r @param {string} branch @param {string} sha */
    createBranch: (r, branch, sha) => request('POST', `${rp(r)}/git/refs`, { ref: `refs/heads/${br(branch)}`, sha }),
    /** Files and commits between two refs. @param {{ owner: string, name: string }} r @param {string} baseRef @param {string} head */
    async compare(r, baseRef, head) {
      const c = await request('GET', `${rp(r)}/compare/${br(baseRef)}...${br(head)}`);
      return {
        aheadBy: c.ahead_by, behindBy: c.behind_by, status: c.status, headSha: c.commits?.at(-1)?.sha ?? null,
        commits: (c.commits ?? []).map((/** @type {any} */ x) => ({ sha: x.sha, message: redact(String(x.commit?.message ?? '')).slice(0, 300), author: x.commit?.author?.name ?? null })),
        files: (c.files ?? []).map((/** @type {any} */ x) => ({ path: x.filename, status: x.status, additions: x.additions, deletions: x.deletions })),
      };
    },
    /** @param {{ owner: string, name: string }} r @param {{ title: string, head: string, base: string, body: string, draft?: boolean }} p */
    createPull: (r, p) => request('POST', `${rp(r)}/pulls`, { title: p.title.slice(0, 240), head: br(p.head), base: br(p.base), body: p.body, draft: p.draft !== false, maintainer_can_modify: false }),
    /** @param {{ owner: string, name: string }} r @param {number} n */
    pull: (r, n) => request('GET', `${rp(r)}/pulls/${Number(n)}`),
    /** Open PRs from a branch. @param {{ owner: string, name: string }} r @param {string} head */
    pullsFor: (r, head) => request('GET', `${rp(r)}/pulls?state=open&head=${encodeURIComponent(`${r.owner}:${br(head)}`)}`),
    /** CI of a commit: check runs and the combined status. @param {{ owner: string, name: string }} r @param {string} sha */
    async checks(r, sha) {
      const [runs, status] = await Promise.all([request('GET', `${rp(r)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`), request('GET', `${rp(r)}/commits/${encodeURIComponent(sha)}/status`)]);
      const list = (runs.check_runs ?? []).map((/** @type {any} */ x) => ({ name: x.name, status: x.status, conclusion: x.conclusion }));
      const pending = list.some((/** @type {any} */ x) => x.status !== 'completed') || status.state === 'pending' && (status.statuses ?? []).length > 0;
      const failed = list.some((/** @type {any} */ x) => ['failure', 'timed_out', 'cancelled', 'action_required'].includes(x.conclusion)) || status.state === 'failure' || status.state === 'error';
      return { pending, failed, green: !pending && !failed, runs: list };
    },
    /** Review states (texts stay on GitHub). @param {{ owner: string, name: string }} r @param {number} n */
    async reviews(r, n) {
      const list = await request('GET', `${rp(r)}/pulls/${Number(n)}/reviews?per_page=100`);
      return list.map((/** @type {any} */ x) => ({ user: x.user?.login ?? null, state: x.state, commitId: x.commit_id, submittedAt: x.submitted_at }));
    },
    /**
     * Merges only if the PR head is still exactly `sha` (GitHub answers 409 otherwise).
     * @param {{ owner: string, name: string }} r @param {number} n @param {{ sha: string, method?: 'squash' | 'merge' | 'rebase' }} m
     */
    merge: (r, n, m) => request('PUT', `${rp(r)}/pulls/${Number(n)}/merge`, { sha: m.sha, merge_method: m.method ?? 'squash' }),
    // --- Actions ---------------------------------------------------------------------------
    /** @param {{ owner: string, name: string }} r @param {string} workflow file name */
    workflow: (r, workflow) => request('GET', `${rp(r)}/actions/workflows/${encodeURIComponent(workflow)}`),
    /** @param {{ owner: string, name: string }} r @param {string} workflow @param {string} ref @param {Record<string, string>} inputs */
    dispatch: (r, workflow, ref, inputs) => request('POST', `${rp(r)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, { ref: br(ref), inputs }),
    /** @param {{ owner: string, name: string }} r @param {string} workflow @param {{ createdSince: string }} q */
    async runs(r, workflow, q) {
      const d = await request('GET', `${rp(r)}/actions/workflows/${encodeURIComponent(workflow)}/runs?event=workflow_dispatch&per_page=50&created=${encodeURIComponent(`>=${q.createdSince}`)}`);
      return d.workflow_runs ?? [];
    },
    /** @param {{ owner: string, name: string }} r @param {number} id */
    run: (r, id) => request('GET', `${rp(r)}/actions/runs/${Number(id)}`),
    /** @param {{ owner: string, name: string }} r @param {number} id */
    cancelRun: (r, id) => request('POST', `${rp(r)}/actions/runs/${Number(id)}/cancel`),
    /** @param {{ owner: string, name: string }} r @param {number} id */
    jobs: async (r, id) => (await request('GET', `${rp(r)}/actions/runs/${Number(id)}/jobs?per_page=50`)).jobs ?? [],
    /** Plain-text log of one job (redacted). @param {{ owner: string, name: string }} r @param {number} jobId */
    jobLog: (r, jobId) => request('GET', `${rp(r)}/actions/jobs/${Number(jobId)}/logs`, undefined, { raw: true, accept: 'application/vnd.github+json' }),
    /** @param {{ owner: string, name: string }} r @param {number} id */
    artifacts: async (r, id) => (await request('GET', `${rp(r)}/actions/runs/${Number(id)}/artifacts?per_page=100`)).artifacts ?? [],
  };
}

/** @typedef {ReturnType<typeof createGitHub>} GitHub */
