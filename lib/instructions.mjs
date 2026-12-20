// @ts-check
/**
 * Provider-neutral project instructions for the generic runtime.
 *
 * Order, each file at most once:
 *   1. Shared rules: `.claude/harness/regeln.md` in a project (vendored harness), or `regeln.md`
 *      in the harness repo itself (only there). Always loaded explicitly, so they do not depend on a
 *      Claude-specific `@import` line.
 *   2. `AGENTS.md`: the neutral project file. Loaded only while the guard protects it as a rule
 *      file, because agents could otherwise rewrite their own instructions. Until then it is
 *      ignored with a warning.
 *   3. `CLAUDE.md`: compatibility. Its `@path` imports are inlined only when they name a plain
 *      file under the rule paths (no symlink); a file already loaded above is not repeated.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRulePath } from '../hooks/rule-paths.mjs';

// The harness repo this module belongs to. Its root regeln.md counts as the shared rules only
// there: in a project, a root regeln.md is an ordinary file an agent could write.
const OWN_REPO = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));

/**
 * @param {string} projectDir
 * @param {{ isProtected?: (rel: string) => boolean }} [opts]
 * @returns {{ text: string, sources: { file: string, role: 'shared-rules'|'project'|'compat' }[], warnings: string[] }}
 */
export function loadInstructions(projectDir, opts = {}) {
  const isProtected = opts.isProtected ?? isRulePath;
  const root = realpathSync(path.resolve(projectDir));
  const inside = (/** @type {string} */ f) => f === root || f.startsWith(`${root}${path.sep}`);
  // A file counts only as itself: inside the project, a regular file, no symlink anywhere on its
  // path (a link could pull in the credential store or a file an agent wrote).
  const plain = (/** @type {string} */ abs) => {
    try { return inside(abs) && realpathSync(abs) === abs && statSync(abs).isFile(); } catch { return false; }
  };
  /** @type {Set<string>} */
  const loaded = new Set();
  /** @type {{ file: string, role: 'shared-rules'|'project'|'compat' }[]} */
  const sources = [];
  /** @type {string[]} */
  const parts = [];
  /** @type {string[]} */
  const warnings = [];
  const read = (/** @type {string} */ abs) => readFileSync(abs, 'utf8').trim();
  const add = (/** @type {string} */ rel, /** @type {'shared-rules'|'project'|'compat'} */ role, /** @type {string} */ text) => {
    sources.push({ file: rel, role });
    parts.push(`<!-- source: ${rel} -->\n${text}`);
  };

  const shared = ['.claude/harness/regeln.md', ...(root === OWN_REPO ? ['regeln.md'] : [])].find((rel) => plain(path.join(root, rel)));
  if (shared) {
    const abs = path.join(root, shared);
    loaded.add(abs);
    add(shared, 'shared-rules', read(abs));
  }

  const agentsMd = path.join(root, 'AGENTS.md');
  if (existsSync(agentsMd)) {
    if (isProtected('AGENTS.md') && plain(agentsMd)) {
      loaded.add(agentsMd);
      add('AGENTS.md', 'project', read(agentsMd));
    } else {
      warnings.push('AGENTS.md ignored: the guard does not protect it as a rule file, so an agent could rewrite its own instructions');
    }
  }

  const claudeMd = path.join(root, 'CLAUDE.md');
  if (plain(claudeMd)) {
    const text = read(claudeMd).split('\n').map((line) => {
      const m = /^@(\S+)\s*$/.exec(line.trim());
      if (!m) return line;
      const f = path.resolve(root, m[1]);
      if (!inside(f) || !existsSync(f)) return line;
      if (loaded.has(f)) return `<!-- ${m[1]}: loaded above -->`;
      // Only rule files: an import of a file an agent can change would let it rewrite the
      // instructions of later runs. Claude Code itself inlines any import; the generic runtime does not.
      const rel = path.relative(root, f).split(path.sep).join('/');
      if (!isProtected(rel) || !plain(f)) {
        warnings.push(`CLAUDE.md import ${m[1]} ignored: only plain files under the rule paths are inlined`);
        return `<!-- ${m[1]}: ignored, not a protected rule file -->`;
      }
      loaded.add(f);
      return read(f);
    }).join('\n').trim();
    add('CLAUDE.md', 'compat', text);
  }

  return { text: parts.join('\n\n'), sources, warnings };
}
