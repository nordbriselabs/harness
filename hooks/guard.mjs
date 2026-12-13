#!/usr/bin/env node
// @ts-check
/**
 * PreToolUse guard for autonomous runs (docs/design.md → section 7). Active only when
 * CLAUDE_CODE_REMOTE=true or HARNESS_AUTONOMOUS=1; otherwise every call is allowed.
 *
 * Blocks: pushes to anything but `claude/…` branches, force and tag pushes, every merge (the
 * `automerge` workflow merges), releases, repository settings, secrets, rulesets, approvals,
 * edits and deletes of comments, credential reads, direct reads of issue and PR text (agents read
 * it through bin/gh-read.mjs with its author filter), edits of rule files, WebFetch/WebSearch.
 * A shell command that contains a guarded word but cannot be split safely is blocked.
 *
 * The guard reads text: a script or interpreter that builds a command at run time is beyond it.
 * The ruleset on `main`, CODEOWNERS and the bot's token rights are the hard boundaries.
 * CLI: hook JSON on stdin; exit 2 with the reason on stderr blocks the call.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRulePath } from './rule-paths.mjs';

/** @typedef {{ allow: true } | { allow: false, reason: string }} Verdict */
/**
 * @typedef {object} Deps
 * @property {Record<string, string | undefined>} env
 * @property {string} projectDir
 * @property {(cwd: string) => string} currentBranch
 * @property {() => string} repo `owner/name` of the origin remote
 */

/** @type {Verdict} */
const ALLOW = { allow: true };
/** @param {string} reason @returns {Verdict} */
const deny = (reason) => ({ allow: false, reason });

/** @param {Record<string, string | undefined>} env */
export const isActive = (env) => env.CLAUDE_CODE_REMOTE === 'true' || env.HARNESS_AUTONOMOUS === '1';

/** Words without which a shell command cannot do anything this guard blocks. */
const GUARDED = /(^|[^\w.-])(git|gh|curl|wget)(?![\w-])|api\.github\.com|credential/;
/** @param {string} text */
const guarded = (text) => GUARDED.test(text.replace(/\\\n/g, '').replace(/['"\\]/g, '').toLowerCase());
const SUBSTITUTION = /\$\(|`|<\(|>\(/;
const HAS_EXPANSION = /[$`]/;
const READ_VIA_GH_READ = 'read issue and PR text only through bin/gh-read.mjs (author filter).';
const NO_MERGE = 'agents never merge; the automerge workflow merges after review.';

// ---------------------------------------------------------------------------------------------
// Shell parsing
// ---------------------------------------------------------------------------------------------

/**
 * Splits a command into segments at unquoted `;`, `|`, `&`, `(`, `)` and newlines, with quotes
 * removed, redirections and comments dropped and bodies of quoted heredocs skipped. `raw` keeps
 * the segment text to look for `$` and backticks.
 * @param {string} command
 * @returns {{ words: string[], raw: string }[]}
 */
export function splitCommand(command) {
  const text = command.replace(/\\\n/g, '');
  /** @type {{ words: string[], raw: string }[]} */
  const segments = [];
  /** @type {string[]} */
  let words = [];
  let word = '';
  let inWord = false;
  let quotedWord = false;
  let raw = '';
  /** @type {string | null} */
  let quote = null;
  let dropNext = false; // the next word is a redirection target
  /** @type {{ strip: boolean } | null} */
  let heredocOp = null; // the next word is a heredoc delimiter
  /** @type {{ delim: string, quoted: boolean, strip: boolean }[]} */
  let heredocs = [];

  const endWord = () => {
    if (inWord) {
      if (heredocOp) heredocs.push({ delim: word, quoted: quotedWord, strip: heredocOp.strip });
      else if (!dropNext) words.push(word);
      heredocOp = null;
      dropNext = false;
    }
    word = '';
    inWord = false;
    quotedWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push({ words, raw: raw.trim() });
    words = [];
    raw = '';
    dropNext = false;
    heredocOp = null;
  };
  /** Skips the bodies of pending heredocs after the newline at `i`; returns the new index. */
  const skipHeredocs = (/** @type {number} */ i) => {
    const pending = heredocs;
    heredocs = [];
    if (pending.length === 0 || pending.some((h) => !h.quoted)) return i; // unquoted: parse body
    let pos = i + 1;
    for (const h of pending) {
      while (pos <= text.length) {
        const end = text.indexOf('\n', pos);
        const line = text.slice(pos, end < 0 ? text.length : end);
        pos = end < 0 ? text.length + 1 : end + 1;
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
      }
    }
    return pos - 1;
  };

  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      raw += c;
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < text.length) {
        word += text[i + 1];
        raw += text[i + 1];
        i += 1;
      } else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
      quotedWord = true;
      raw += c;
      continue;
    }
    if (c === '\\' && i + 1 < text.length) {
      word += text[i + 1];
      raw += c + text[i + 1];
      inWord = true;
      quotedWord = true;
      i += 1;
      continue;
    }
    if (c === '#' && !inWord) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
      continue;
    }
    if (c === '<' || c === '>' || (c === '&' && text[i + 1] === '>')) {
      if (inWord && !quotedWord && /^\d+$/.test(word)) {
        word = '';
        inWord = false;
      } else endWord();
      let op = c;
      while (i + 1 < text.length && /[<>&|-]/.test(text[i + 1])) op += text[++i];
      raw += op;
      if (op.startsWith('<<') && !op.startsWith('<<<')) heredocOp = { strip: op === '<<-' };
      dropNext = true;
      continue;
    }
    if (c === '\n') {
      endSegment();
      i = skipHeredocs(i);
      continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '(' || c === ')') {
      endSegment();
      continue;
    }
    if (c === ' ' || c === '\t') {
      endWord();
      raw += c;
      continue;
    }
    word += c;
    inWord = true;
    raw += c;
  }
  endSegment();
  return segments;
}

const WRAPPERS = new Set(['env', 'command', 'sudo', 'nice', 'nohup', 'time', 'exec', 'builtin']);
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{', '}']);
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Drops `VAR=value` prefixes, keywords and wrappers such as `env` or `timeout 30`. @param {string[]} all */
function stripPrefixes(all) {
  /** @type {{ name: string, value: string }[]} */
  const assignments = [];
  let i = 0;
  while (i < all.length) {
    const w = all[i];
    const assignment = ASSIGNMENT.exec(w);
    if (assignment) {
      assignments.push({ name: assignment[1], value: assignment[2] });
      i += 1;
    } else if (KEYWORDS.has(w) || WRAPPERS.has(path.basename(w))) i += 1;
    else if (path.basename(w) === 'timeout') {
      i += 1;
      while (i < all.length && all[i].startsWith('-')) i += 1;
      i += 1; // the duration
    } else break;
  }
  return { words: all.slice(i), assignments };
}

/** Variables that make git or gh run commands or use other credentials, unless set to these. */
const RISKY_ENV = /^(GIT_CONFIG.*|GIT_SSH.*|GIT_EXEC_PATH|GIT_ASKPASS|SSH_ASKPASS|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_PAGER|GIT_EXTERNAL_DIFF|GH_.*|GITHUB_TOKEN|PAGER|EDITOR|VISUAL|BROWSER)$/;
const SAFE_ENV_VALUES = new Set(['', 'true', ':', 'cat']);

/** Commands that never run their arguments as code; the value lists options that would. */
const HARMLESS = new Map(
  Object.entries({
    echo: null, printf: null, cat: null, grep: null, egrep: null, fgrep: null, rg: /^--pre/, ls: null,
    head: null, tail: null, wc: null, sort: /^--compress-prog/, uniq: null, cut: null, tr: null, jq: null,
    cd: null, pwd: null, test: null, '[': null, '[[': null, true: null, false: null, mkdir: null,
    touch: null, cp: null, mv: null, rm: null, diff: null, which: null, type: null, file: null, stat: null,
    basename: null, dirname: null, realpath: null, readlink: null, tee: null, column: null, nl: null,
    sleep: null, tree: null, du: null, df: null, wait: null, exit: null, return: null, fi: null, done: null,
  }),
);
/** @param {string} name @param {string[]} args */
function harmless(name, args) {
  if (!HARMLESS.has(name)) return false;
  const forbidden = HARMLESS.get(name);
  return !forbidden || !args.some((a) => forbidden.test(a));
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'source', '.', 'parallel', 'watch']);
const XARGS_OPTIONS_WITH_VALUE = new Set(['-I', '-i', '-n', '-P', '-L', '-l', '-s', '-d', '-E', '-e', '-a']);
const INLINE_CODE = /^(-e|-p|-pe|-ep|--eval|--print)(=|$)/;

/**
 * @typedef {object} Ctx
 * @property {string} cwd
 * @property {boolean} guardedCommand the whole command contains a guarded word
 * @property {Deps} deps
 */

/** @param {string[]} allWords @param {string} raw @param {Ctx} ctx @returns {Verdict} */
function checkSegment(allWords, raw, ctx) {
  const { words, assignments } = stripPrefixes(allWords);
  if (words.length === 0) return ALLOW;
  const name = path.basename(words[0]);
  const args = words.slice(1);
  const unsafeName = /[$`*?{}[\]]/.test(words[0]) && words[0] !== '[' && words[0] !== '[[';
  if (unsafeName) return deny(`spell the command name out literally (not "${words[0]}") so the guard can check it.`);
  for (const a of assignments) {
    if (guarded(a.value)) return deny(`do not put git, gh or curl commands into ${a.name}=…; run them directly.`);
    if ((name === 'git' || name === 'gh') && RISKY_ENV.test(a.name) && !SAFE_ENV_VALUES.has(a.value)) {
      return deny(`${a.name}=… is not allowed in front of ${name}.`);
    }
  }
  if (name === 'git') return checkGit(args, raw, ctx);
  if (name === 'gh') return checkGh(args, raw, ctx);
  if (name === 'curl' || name === 'wget') return checkCurl(raw);
  const why = `run git, gh and curl directly, not through ${name}, so the guard can check them.`;
  if (SHELLS.has(name)) return ctx.guardedCommand ? deny(why) : ALLOW;
  if (name === 'xargs') return checkInner(xargsCommand(args), ctx, why);
  if (name === 'find') {
    const exec = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
    if (exec >= 0) return checkInner(args.slice(exec + 1), ctx, why);
  } else if (name === 'node' && !args.some((a) => INLINE_CODE.test(a))) return ALLOW;
  if (guarded(raw) && !harmless(name, args)) return deny(why);
  return ALLOW;
}

/** A command that xargs or find runs with extra arguments may only be a harmless one. */
/** @param {string[]} inner @param {Ctx} ctx @param {string} why @returns {Verdict} */
function checkInner(inner, ctx, why) {
  if (!ctx.guardedCommand) return ALLOW;
  const name = path.basename(inner[0] ?? 'echo');
  return harmless(name, inner.slice(1)) && name !== 'find' ? ALLOW : deny(why);
}

/** @param {string[]} args */
function xargsCommand(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += XARGS_OPTIONS_WITH_VALUE.has(args[i]) ? 2 : 1;
  return args.slice(i);
}

// ---------------------------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------------------------

/** Subcommands agents may run; anything else could be an alias. */
const GIT_SUBCOMMANDS = new Set(
  ('add am annotate apply archive bisect blame branch cat-file check-ignore checkout cherry cherry-pick ' +
    'clean clone commit config count-objects describe diff diff-tree fetch for-each-ref format-patch fsck gc ' +
    'grep help init log ls-files ls-remote ls-tree merge merge-base mv name-rev notes prune pull push ' +
    'range-diff rebase reflog remote reset restore revert rev-list rev-parse rm shortlog show show-ref ' +
    'sparse-checkout stash status submodule switch symbolic-ref tag update-index version worktree').split(' '),
);
/** Config keys that run commands, change credentials or redirect pushes. */
const RISKY_CONFIG =
  /^(alias\.|include|core\.(editor|pager|sshcommand|hookspath|fsmonitor|askpass|gitproxy)|sequence\.editor|pager\.|credential|filter\.|url\.|remote\.|push\.|branch\.|diff\..*\.(command|textconv)|merge\..*\.driver|gpg\.|interactive\.|protocol\.|http\.|uploadpack\.|receive\.)/i;
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
const EXPANSION_SENSITIVE = new Set(['push', 'config', 'submodule', 'bisect', 'rebase', 'fetch', 'pull', 'clone', 'ls-remote', 'archive', 'remote']);

/** @param {string} kv */
function riskyConfig(kv) {
  const [key, ...rest] = kv.split('=');
  const value = rest.join('=');
  if (/^(core|sequence)\.editor$/i.test(key) && (value === 'true' || value === ':')) return false;
  return RISKY_CONFIG.test(key);
}

/** @param {string[]} args @param {string} raw @param {Ctx} ctx @returns {Verdict} */
function checkGit(args, raw, ctx) {
  let i = 0;
  let dir = ctx.cwd;
  while (i < args.length && args[i].startsWith('-')) {
    const [opt, attached] = args[i].startsWith('--') ? args[i].split(/=(.*)/s) : [args[i], undefined];
    const value = attached ?? (GIT_GLOBAL_WITH_VALUE.has(opt) ? args[i + 1] ?? '' : '');
    if (HAS_EXPANSION.test(args[i]) || HAS_EXPANSION.test(value)) return deny('write git options literally, without $ or backticks.');
    if (opt === '--config-env') return deny('git --config-env is not allowed.');
    if (opt === '-c' && riskyConfig(value)) return deny(`git -c ${value.split('=')[0]} is not allowed.`);
    if (opt === '-C') dir = path.resolve(ctx.cwd, value);
    i += GIT_GLOBAL_WITH_VALUE.has(opt) && attached === undefined ? 2 : 1;
  }
  const sub = args[i] ?? '';
  const rest = args.slice(i + 1);
  if (/^credential/.test(sub)) return deny('git credential commands print credentials.');
  if (!sub) return ALLOW;
  if (!GIT_SUBCOMMANDS.has(sub)) return deny(`git ${sub} is not on the guard's list of git commands (no aliases).`);
  if (EXPANSION_SENSITIVE.has(sub) && HAS_EXPANSION.test(raw)) {
    return deny(`write git ${sub} without $ or backticks, with every name spelled out.`);
  }
  if (sub === 'config' && rest.some((a) => riskyConfig(a) || /^(-e|--edit|edit)$/.test(a))) {
    return deny('this git config key runs commands, changes credentials or redirects pushes; it is not allowed.');
  }
  if (sub === 'rebase' && rest.some((a) => /^(-x|--exec)(=|$)/.test(a) || /^-[^-]*x/.test(a))) {
    return deny('git rebase --exec is not allowed.');
  }
  if ((sub === 'submodule' && rest.includes('foreach')) || (sub === 'bisect' && rest[0] === 'run')) {
    return deny(`git ${sub} ${rest.includes('foreach') ? 'foreach' : 'run'} runs commands; run them directly.`);
  }
  if (['fetch', 'pull', 'clone', 'ls-remote', 'archive'].includes(sub) && rest.some((a) => /^(--upload-pack|--exec|-u)(=|$)/.test(a))) {
    return deny(`git ${sub} with a custom upload-pack is not allowed.`);
  }
  if (sub === 'push') return checkPush(rest, dir, ctx.deps);
  return ALLOW;
}

const PUSH_LONG_OPTIONS = new Set([
  '--set-upstream', '--verbose', '--quiet', '--progress', '--no-progress', '--no-verify', '--verify',
  '--dry-run', '--porcelain', '--atomic', '--no-atomic', '--push-option', '--repo', '--ipv4', '--ipv6',
]);

/** @param {string[]} args @param {string} dir @param {Deps} deps @returns {Verdict} */
function checkPush(args, dir, deps) {
  /** @type {string[]} */
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const name = a.split('=')[0];
      if (!PUSH_LONG_OPTIONS.has(name)) return deny(`git push ${name} is not allowed: push one claude/… branch, never force or tags.`);
      if ((name === '--push-option' || name === '--repo') && !a.includes('=')) i += 1;
      continue;
    }
    if (a === '-o') {
      i += 1;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      if (!/^-([uvqn46]+|o.+)$/.test(a)) return deny(`git push ${a} is not allowed (no force, no delete).`);
      continue;
    }
    positional.push(a);
  }
  const refspecs = positional.slice(1);
  /** @returns {string | null} */
  const branch = () => {
    try {
      return deps.currentBranch(dir);
    } catch {
      return null;
    }
  };
  if (refspecs.length === 0) {
    const current = branch();
    if (current === null) return deny('could not read the current branch; name the claude/… branch explicitly.');
    return current.startsWith('claude/') ? ALLOW : deny(`the current branch "${current}" is no claude/… branch.`);
  }
  for (const spec of refspecs) {
    if (spec.startsWith('+')) return deny('force refspecs (+…) are not allowed.');
    if (spec.startsWith(':')) return deny('deleting remote branches is not allowed.');
    if (/[{}*?[\]~^]/.test(spec)) return deny(`spell the refspec "${spec}" out literally.`);
    let dst = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec;
    if (dst === 'HEAD' || dst === '@') {
      const current = branch();
      if (current === null) return deny('could not read the current branch; name the claude/… branch explicitly.');
      dst = current;
    }
    dst = dst.replace(/^refs\/heads\//, '');
    if (dst.startsWith('refs/')) return deny(`pushing ${dst} is not allowed (tags and other refs belong to the founder).`);
    if (!dst.startsWith('claude/')) return deny(`agents push only claude/… branches, not "${dst}".`);
  }
  return ALLOW;
}

// ---------------------------------------------------------------------------------------------
// gh
// ---------------------------------------------------------------------------------------------

/** gh groups and the subcommands agents may run (null: any). */
const GH_ALLOWED = {
  auth: ['status'],
  pr: ['create', 'comment', 'edit', 'close', 'reopen', 'ready', 'checkout', 'diff', 'checks', 'review', 'update-branch'],
  issue: ['create', 'comment', 'edit', 'close', 'reopen', 'develop'],
  label: ['list', 'create', 'edit', 'clone'],
  release: ['list', 'view', 'download'],
  repo: ['view', 'list', 'clone'],
  run: ['list', 'view', 'watch', 'download'],
  workflow: ['list', 'view'],
  secret: ['list'],
  variable: ['list', 'get'],
  search: ['code', 'repos', 'commits'],
  cache: ['list'],
  extension: ['list'],
  alias: ['list'],
  config: ['get', 'list'],
  'ssh-key': ['list'],
  'gpg-key': ['list'],
  browse: null,
  help: null,
  version: null,
  completion: null,
};

/** @param {string[]} args @param {string} raw @param {Ctx} ctx @returns {Verdict} */
function checkGh(args, raw, ctx) {
  const i = args.findIndex((a) => !a.startsWith('-'));
  if (i < 0) return ALLOW;
  if (HAS_EXPANSION.test(raw)) return deny('write gh commands without $ or backticks; put text into a file (--body-file).');
  const group = args[i];
  const sub = args[i + 1] ?? '';
  const rest = args.slice(i + 1);
  if (group === 'api') return checkApi(rest, ctx);
  if ((group === 'issue' || group === 'pr') && ['view', 'list', 'status'].includes(sub)) return deny(READ_VIA_GH_READ);
  if (group === 'search' && ['issues', 'prs'].includes(sub)) return deny(READ_VIA_GH_READ);
  if (group === 'status') return deny(READ_VIA_GH_READ);
  if (group === 'pr' && sub === 'merge') return deny(NO_MERGE);
  if (group === 'pr' && sub === 'review' && rest.some((a) => /^(-a|--approve)$/.test(a) || /^-[^-]*a/.test(a))) {
    return deny('agents never approve pull requests.');
  }
  if (group === 'auth' && (sub !== 'status' || rest.some((a) => /^(-t|--show-token)$/.test(a)))) {
    return deny(`gh auth ${sub} is not allowed (credentials).`);
  }
  if (!Object.hasOwn(GH_ALLOWED, group)) return deny(`gh ${group} is not allowed for agents.`);
  const allowed = GH_ALLOWED[/** @type {keyof typeof GH_ALLOWED} */ (group)];
  if (allowed && !allowed.includes(sub)) return deny(`gh ${group} ${sub} is not allowed for agents (settings, releases, secrets).`);
  if (group === 'issue' || group === 'pr') {
    for (let j = 0; j < rest.length; j += 1) {
      const [opt, attached] = rest[j].split(/=(.*)/s);
      if (opt === '--body-file' || opt === '-F') {
        const problem = fileProblem(attached ?? rest[j + 1] ?? '', ctx);
        if (problem) return deny(problem);
      }
    }
  }
  return ALLOW;
}

const API_OPTIONS_WITH_VALUE = new Set([
  '-X', '--method', '-f', '--raw-field', '-F', '--field', '-H', '--header', '--input',
  '-q', '--jq', '-t', '--template', '--cache', '--hostname', '-p', '--preview',
]);
const FIELD_OPTIONS = new Set(['-f', '--raw-field', '-F', '--field']);

/** @param {string[]} args */
function parseApi(args) {
  /** @type {string | null} */
  let method = null;
  /** @type {string | null} */
  let input = null;
  /** @type {string[]} */
  const positional = [];
  /** @type {{ flag: string, key: string, value: string }[]} */
  const fields = [];
  for (let i = 0; i < args.length; i += 1) {
    let a = args[i];
    /** @type {string | undefined} */
    let value;
    if (a.startsWith('--') && a.includes('=')) {
      value = a.slice(a.indexOf('=') + 1);
      a = a.slice(0, a.indexOf('='));
    } else if (/^-[XfFHqtp]./.test(a)) {
      value = a.slice(2);
      a = a.slice(0, 2);
    }
    if (API_OPTIONS_WITH_VALUE.has(a)) {
      if (value === undefined) {
        value = args[i + 1] ?? '';
        i += 1;
      }
      if (a === '-X' || a === '--method') method = value.toUpperCase();
      else if (a === '--input') input = value;
      else if (FIELD_OPTIONS.has(a)) {
        const eq = value.indexOf('=');
        fields.push({ flag: a, key: eq < 0 ? value : value.slice(0, eq), value: eq < 0 ? '' : value.slice(eq + 1) });
      }
      continue;
    }
    if (!a.startsWith('-')) positional.push(a);
  }
  return { method, positional, fields, input };
}

const REPO_PATH = 'repos/[^/]+/[^/]+';
/** Endpoints whose answers carry text by other people. */
const TEXT_READS = [
  new RegExp(`^${REPO_PATH}/issues(/|$)`, 'i'),
  new RegExp(`^${REPO_PATH}/pulls(/(?!\\d+/files$)|$)`, 'i'),
  new RegExp(`^${REPO_PATH}/(.+/)?(comments|discussions)(/|$)`, 'i'),
  /^search\/issues$/i,
];
const SETTINGS = new RegExp(`^${REPO_PATH}(/.+)?/(rulesets|secrets|protection|hooks|keys)(/|$)`, 'i');

/** @param {string[]} args @param {Ctx} ctx @returns {Verdict} */
function checkApi(args, ctx) {
  const { method: explicit, positional, fields, input } = parseApi(args);
  if (positional.length === 0) return ALLOW;
  if (positional.length > 1) return deny('gh api takes one endpoint.');
  const endpoint = positional[0].replace(/^https:\/\/api\.github\.com\//i, '').replace(/^\/+/, '').split('?')[0];
  const method = explicit ?? (fields.length > 0 || input !== null ? 'POST' : 'GET');
  if (/^graphql$/i.test(endpoint)) return deny('gh api graphql is not allowed; use REST endpoints (and gh-read for issue/PR text).');
  const withoutPlaceholders = endpoint.replace(/\{(owner|repo|branch)\}/g, 'x');
  if (/[%\\{}\s]|(^|\/)\.\.?(\/|$)|\/\/|:owner|:repo/.test(withoutPlaceholders)) {
    return deny('spell the gh api endpoint out literally, without escapes or dot segments.');
  }
  if (SETTINGS.test(endpoint)) return deny('rulesets, secrets, branch protection, hooks and keys belong to the founder.');
  if (/\/merges?$/i.test(endpoint)) return deny(NO_MERGE);
  if (method === 'GET' || method === 'HEAD') {
    return TEXT_READS.some((r) => r.test(endpoint)) ? deny(READ_VIA_GH_READ) : ALLOW;
  }
  if (endpoint !== withoutPlaceholders) return deny('spell owner and repo out in gh api writes, without {owner}/{repo}.');
  let repo;
  try {
    repo = ctx.deps.repo();
  } catch {
    return deny('could not read the origin repository; gh api writes are blocked.');
  }
  const writable = new RegExp(`^repos/${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(issues|pulls|labels|milestones)(/|$)`, 'i');
  if (!writable.test(endpoint)) return deny(`gh api writes are allowed only on issues, pulls, labels and milestones of ${repo}.`);
  if (/\/(issues|pulls)\/comments\/\d+$/i.test(endpoint) && method !== 'POST') return deny('agents never edit or delete comments.');
  if (/\/pulls\/\d+\/reviews\/\d+(\/.*)?$/i.test(endpoint) && method !== 'POST') return deny('agents never edit, delete or dismiss reviews.');
  if (fields.some((f) => f.key === 'event' && /^approve$/i.test(f.value))) return deny('agents never approve pull requests.');
  if (input !== null && /\/reviews(\/|$)/i.test(endpoint)) return deny('send reviews with -f fields, not --input.');
  for (const f of fields) {
    if ((f.flag === '-F' || f.flag === '--field') && f.value.startsWith('@')) {
      const problem = fileProblem(f.value.slice(1), ctx);
      if (problem) return deny(problem);
    }
  }
  if (input !== null) {
    const problem = fileProblem(input, ctx);
    if (problem) return deny(problem);
  }
  return ALLOW;
}

/** Why gh must not send this file, or null. @param {string} file @param {Ctx} ctx */
function fileProblem(file, ctx) {
  if (file === '' || file === '-') return 'send text from a file in the repository or the temp directory, not stdin.';
  if (file.startsWith('~')) return 'gh sends only files from the repository or the temp directory.';
  const abs = path.resolve(ctx.cwd, file);
  const roots = [ctx.deps.projectDir, tmpdir(), '/tmp'];
  if (!roots.some((r) => abs === r || abs.startsWith(r.replace(/\/$/, '') + '/'))) {
    return 'gh sends only files from the repository or the temp directory.';
  }
  if (/(^|\/)(\.env[^/]*|\.git\/.*|.*\.(pem|key|p8|p12)|id_[^/]*|settings\.local\.json|\.git-credentials|\.netrc|\.npmrc|hosts\.yml)$/.test(abs)) {
    return 'gh never sends secrets, keys, .env, .git or local settings.';
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// curl, MCP, files
// ---------------------------------------------------------------------------------------------

const GITHUB_HTTP =
  /api\.github\.com|uploads\.github\.com|patch-diff\.githubusercontent\.com|github\.com\/[^\s/]+\/[^\s/]+\/(issues|pull|pulls|discussions)\b/i;

/** @param {string} raw @returns {Verdict} */
function checkCurl(raw) {
  if (HAS_EXPANSION.test(raw)) return deny('write curl and wget commands without $ or backticks.');
  if (GITHUB_HTTP.test(raw)) return deny(`use gh api for GitHub, not curl or wget; ${READ_VIA_GH_READ}`);
  return ALLOW;
}

const MCP_BLOCKED =
  /merge|push_files|create_or_update_file|delete_file|create_branch|update_ref|release|tag|secret|ruleset|protection|workflow|repositor|fork|collaborator|hook|team|org|dismiss|minimize|(update|delete|edit)_\w*comment|comment\w*_(update|delete|edit)/i;
const MCP_TEXT_READ =
  /^(get|list|search|read)_.*(issue|pull|comment|review|discussion|notification)|(issue|pull_request|comment|review|discussion|notification)s?_(read|get|list|search)/i;
const MCP_CODE_READ = /pull_request_(files|diff|status)$/i;

/** @param {string} tool @param {Record<string, any>} toolInput @returns {Verdict} */
function checkMcp(tool, toolInput) {
  const name = tool.split('__').pop() ?? '';
  if (MCP_BLOCKED.test(name)) return deny(`the GitHub MCP tool ${name} is not allowed for agents.`);
  if (/"event"\s*:\s*"approve"/i.test(JSON.stringify(toolInput))) return deny('agents never approve pull requests.');
  if (/^pull_request_read$/i.test(name) && /^get_(diff|files|status)$/.test(String(toolInput.method ?? ''))) return ALLOW;
  if (MCP_TEXT_READ.test(name) && !MCP_CODE_READ.test(name)) return deny(READ_VIA_GH_READ);
  return ALLOW;
}

/** @param {Record<string, any>} toolInput @param {Deps} deps @returns {Verdict} */
function checkFileEdit(toolInput, deps) {
  const file = toolInput.file_path ?? toolInput.notebook_path;
  if (typeof file !== 'string' || file === '') return deny('the guard could not read the file path.');
  const rel = path.relative(deps.projectDir, path.resolve(deps.projectDir, file));
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return ALLOW;
  return isRulePath(rel.split(path.sep).join('/')) ? deny(`${rel} is a rule file; agents never change rule files.`) : ALLOW;
}

// ---------------------------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------------------------

/** @param {string} command @param {string} cwd @param {Deps} deps @returns {Verdict} */
function checkCommand(command, cwd, deps) {
  if (command.includes('GUARD_SELFTEST')) return deny('guard active');
  const guardedCommand = guarded(command);
  if (guardedCommand && SUBSTITUTION.test(command)) {
    return deny('command substitution ($(…), backticks, <(…)) next to git, gh or curl cannot be checked; write text to a file and use -F <file> / --body-file <file>.');
  }
  for (const { words, raw } of splitCommand(command)) {
    const verdict = checkSegment(words, raw, { cwd, guardedCommand, deps });
    if (!verdict.allow) return verdict;
  }
  return ALLOW;
}

/**
 * @param {{ tool_name: string, tool_input: object, cwd?: string }} input
 * @param {Deps} deps
 * @returns {Verdict}
 */
export function decide(input, deps) {
  if (!isActive(deps.env)) return ALLOW;
  const tool = String(input?.tool_name ?? '');
  /** @type {Record<string, any>} */
  const toolInput = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (tool === 'WebFetch' || tool === 'WebSearch') return deny(`${tool} is switched off in autonomous runs.`);
  if (/^(Edit|Write|NotebookEdit|MultiEdit)$/.test(tool)) return checkFileEdit(toolInput, deps);
  if (tool.startsWith('mcp__') && /github/i.test(tool)) return checkMcp(tool, toolInput);
  if (tool !== 'Bash' && tool !== 'Monitor') return ALLOW;
  if (typeof toolInput.command !== 'string') return deny('the guard could not read the command.');
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : deps.projectDir;
  return checkCommand(toolInput.command, cwd, deps);
}

/** @param {string} url @returns {string} `owner/name` */
export function repoFromUrl(url) {
  const match = /([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!match) throw new Error(`cannot read owner/name from ${url}`);
  return `${match[1]}/${match[2]}`;
}

/** @param {string} projectDir @returns {Deps} */
function realDeps(projectDir) {
  /** @param {string[]} args @param {string} cwd */
  const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 5000 }).trim();
  return {
    env: process.env,
    projectDir,
    currentBranch: (cwd) => git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd),
    repo: () => repoFromUrl(git(['remote', 'get-url', 'origin'], projectDir)),
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!isActive(process.env)) process.exit(0);
  /** @type {Verdict} */
  let verdict;
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const projectDir = process.env.CLAUDE_PROJECT_DIR || (typeof input?.cwd === 'string' && input.cwd) || process.cwd();
    verdict = decide(input, realDeps(projectDir));
  } catch (error) {
    verdict = deny(`the guard could not check this call (${String(error).slice(0, 200)}); nothing ran.`);
  }
  if (verdict.allow) process.exit(0);
  process.stderr.write(`Blocked by the harness guard: ${verdict.reason}\n`);
  process.exit(2);
}
