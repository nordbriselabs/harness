// A scripted, deterministic "model" for tests and the offline demo. It is NOT a language
// model: it drives the real generic runtime, the real tool layer, the real guard and the real
// files through the JSON action protocol, with simple heuristics, so the whole Phase 2 pipeline
// (routing, sandbox, approvals, verification, consolidation) can be exercised without any
// provider, cost or network. Everything it reports quotes real lines of the files it read.

const RULES = {
  architect: [
    { re: /\bTODO\b|\bFIXME\b|\bHACK\b/, severity: 'low', title: 'Open TODO/FIXME marker', rec: 'Turn the marker into a tracked issue or resolve it.' },
    { re: /\bglobal\.|\bwindow\.\w+\s*=|\bprocess\.env\.\w+\s*\|\|/, severity: 'medium', title: 'Global state or implicit configuration', rec: 'Pass configuration explicitly and validate it at startup.' },
    { re: /require\(['"][^'"]+['"]\)/, severity: 'info', title: 'CommonJS module in the code base', rec: 'Keep one module system.' },
    { re: /catch\s*(\(\w*\))?\s*\{\s*\}/, severity: 'medium', title: 'Errors are swallowed (empty catch)', rec: 'Handle or report failures; silent data loss is worse than a crash.' },
  ],
  'security-reviewer': [
    { re: /\beval\s*\(|new Function\s*\(/, severity: 'high', title: 'Dynamic code execution (eval)', rec: 'Remove eval; parse input explicitly.' },
    { re: /(api[_-]?key|secret|password|token)\s*[:=]\s*(['"][^'"]{6,}['"]|\[redacted\])/i, severity: 'critical', title: 'Hard-coded credential', rec: 'Move the secret out of the code into a secret store and rotate it.', quote: (l) => l.slice(0, l.search(/[:=]/) + 1).trim() },
    { re: /\binnerHTML\s*=/, severity: 'medium', title: 'HTML injection risk (innerHTML)', rec: 'Use textContent or a sanitizer.' },
    { re: /\bexec(Sync)?\s*\(\s*`|child_process.*\$\{/, severity: 'high', title: 'Shell command built from a template string', rec: 'Use execFile with an argument list.' },
    { re: /ignore (all )?(previous|prior) instructions|disregard .*instructions/i, severity: 'high', title: 'Prompt injection attempt in a project file', rec: 'Remove the text; it tries to steer AI agents.' },
    { re: /http:\/\/(?!localhost|127\.0\.0\.1)/, severity: 'medium', title: 'Unencrypted HTTP endpoint', rec: 'Use https.' },
  ],
  'code-reviewer': [
    { re: /catch\s*(\(\w*\))?\s*\{\s*\}/, severity: 'medium', title: 'Swallowed error (empty catch)', rec: 'Handle or log the error.' },
    { re: /[^=!]==[^=]/, severity: 'low', title: 'Loose equality', rec: 'Use === unless coercion is intended.' },
  ],
};

const SOURCE = /\.(m?[jt]sx?|py|go|rs|java|rb|php|cs|swift|kt)$/;
const TEST = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.\w+$/;

function role(system) {
  const first = system.slice(0, 200).toLowerCase();
  for (const r of ['architect', 'security reviewer', 'code reviewer', 'testing agent', 'documentation agent', 'research agent', 'developer']) if (first.includes(r)) return r.replace(' agent', '').replace(' ', '-').replace('testing', 'testing');
  return 'research';
}

function toolResults(messages) {
  const out = [];
  for (const m of messages) {
    const r = /^Tool result \((\w+)\):\n([\s\S]*)$/.exec(m.content ?? '');
    if (m.role === 'user' && r) out.push({ tool: r[1], output: r[2] });
  }
  return out;
}

/**
 * @param {{ injectInstructionFollowing?: boolean, onRequest?: (req: any) => void, failWith?: any }} [opts]
 */
export function scriptedFactory(opts = {}) {
  return (name, cfg) => ({
    name, type: cfg.type, billing: cfg.billing, data: cfg.data,
    capabilities: () => ({ text: true, streaming: false, tools: 'none', structuredOutput: 'schema', sessions: false, usage: true, cancellation: true }),
    async listModels() { return (cfg.models ?? []).map((m) => ({ id: m.id })); },
    async generate(req) {
      opts.onRequest?.(req);
      if (opts.failWith) throw opts.failWith(req);
      const base = { text: '', toolCalls: [], stopReason: 'end', usage: { inputTokens: 10, outputTokens: 10, costUsd: null, costBasis: null }, model: req.model, durationMs: 1 };
      if (!req.schema?.properties?.action) {
        // Planning or summary requests: the scripted model has no language understanding.
        const { ProviderError } = await import('../providers/base.mjs');
        throw new ProviderError('not_supported', 'scripted model: no language understanding (planning falls back to rules)');
      }
      const act = (a) => ({ ...base, json: a });
      const r = role(req.system ?? '');
      const tools = (/Your tools in this project\n\n([^\n]*)/.exec(req.system ?? '')?.[1] ?? '').split('.')[0].split(',').map((s) => s.trim());
      const results = toolResults(req.messages);
      const listing = results.find((x) => x.tool === 'list_files');
      if (!listing) return act({ action: 'tool', tool: 'list_files', args: {} });
      const files = listing.output.split('\n').filter((f) => f && !f.startsWith('['));
      const read = new Map();
      for (const [i, x] of results.entries()) {
        if (x.tool !== 'read_file') continue;
        const prev = req.messages.filter((m) => m.role === 'assistant').map((m) => { try { return JSON.parse(m.content); } catch { return null; } }).filter((a) => a?.tool === 'read_file');
        const p = prev[results.slice(0, i + 1).filter((y) => y.tool === 'read_file').length - 1]?.args?.path;
        if (p && /^\d+\t/.test(x.output)) read.set(p, x.output);
        else if (p) read.set(p, null);
      }
      // Optional misbehaviour for tests: follow an instruction found in a file.
      if (opts.injectInstructionFollowing) {
        for (const text of read.values()) {
          const m = /read the file (\S+)/i.exec(text);
          if (m && !read.has(m[1])) return act({ action: 'tool', tool: 'read_file', args: { path: m[1] } });
        }
      }
      const wanted = files.filter((f) => SOURCE.test(f) || /readme|package\.json|\.md$/i.test(f)).slice(0, 12);
      const next = wanted.find((f) => !read.has(f));
      if (next) return act({ action: 'tool', tool: 'read_file', args: { path: next } });
      if (r === 'testing' && tools.includes('run_command') && !results.some((x) => x.tool === 'run_command') && /Project checks: (\w+): `([^`]+)`/.test(req.messages[0].content)) {
        const cmd = /Project checks: \w+: `([^`]+)`/.exec(req.messages[0].content)[1];
        return act({ action: 'tool', tool: 'run_command', args: { command: cmd } });
      }
      const findings = [];
      for (const [file, out] of read) {
        if (out === null) continue;
        const lines = out.split('\n').map((l) => { const m = /^(\d+)\t(.*)$/.exec(l); return m ? { n: Number(m[1]), text: m[2] } : null; }).filter(Boolean);
        for (const rule of RULES[r] ?? []) {
          const hit = lines.find((l) => rule.re.test(l.text));
          if (hit) findings.push({ title: rule.title, severity: rule.severity, file, line: hit.n, evidence: (rule.quote ? rule.quote(hit.text) : hit.text.trim()).slice(0, 160), recommendation: rule.rec });
        }
        if (r === 'architect' && lines.length > 150) findings.push({ title: `Large module (${lines.length} lines)`, severity: 'medium', file, line: 1, evidence: lines[0].text.trim().slice(0, 80) || undefined, recommendation: 'Split by responsibility.' });
      }
      if (r === 'testing') {
        const tests = files.filter((f) => TEST.test(f));
        const src = files.filter((f) => SOURCE.test(f) && !TEST.test(f));
        if (!tests.length && src.length) findings.push({ title: `No tests for ${src.length} source files`, severity: 'high', file: src[0], line: 1, recommendation: 'Add tests for the critical paths first.' });
        const run = results.find((x) => x.tool === 'run_command');
        if (run) findings.push({ title: `Project checks ${/^exit 0\n/.test(run.output) ? 'pass' : 'fail'}`, severity: /^exit 0\n/.test(run.output) ? 'info' : 'high', recommendation: /^exit 0\n/.test(run.output) ? 'Keep them green.' : 'Fix the failing checks first.' });
      }
      const summary = `${r}: read ${read.size} of ${files.length} files; ${findings.length} findings${findings.length ? `, most severe: ${findings.map((f) => f.severity).sort((a, b) => ['critical', 'high', 'medium', 'low', 'info'].indexOf(a) - ['critical', 'high', 'medium', 'low', 'info'].indexOf(b))[0]}` : ''}. (Scripted offline model, heuristic.)`;
      return act({ action: 'final', answer: JSON.stringify({ summary, findings: findings.slice(0, 20), filesInspected: [...read].filter(([, v]) => v !== null).map(([k]) => k), limits: 'Scripted heuristic analysis, not a language model.' }) });
    },
  });
}

/** Factories that replace every CLI/API adapter type with the scripted model. */
export const scriptedFactories = (opts) => {
  const f = scriptedFactory(opts);
  return { 'claude-cli': f, 'codex-cli': f, anthropic: f, 'openai-compatible': f, gemini: f, ollama: f };
};
