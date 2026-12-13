#!/usr/bin/env node
// @ts-check
/**
 * PreToolUse guard for autonomous runs (docs/design.md → section 7). Active only when
 * HARNESS_AUTONOMOUS=1; otherwise every call is allowed (the founder's own sessions).
 *
 * Blocks: pushes to anything but `claude/…` branches, force and tag pushes, every merge (the
 * `automerge` workflow merges), releases, repository settings, secrets, rulesets, approvals,
 * edits and deletes of comments, edits of issue and PR bodies, credential reads, direct reads of
 * issue and PR text (agents read it through bin/gh-read.mjs with its author filter), changes to
 * rule files, `.git/` and user configuration, WebFetch/WebSearch, and shell commands it cannot
 * split safely (fail closed).
 *
 * This is layer 2: it stops accidental and naive misuse. It reads text, so a script or program
 * that builds a command at run time is beyond it. The server-side ruleset on `main`, CODEOWNERS
 * and the bot's token rights are the real boundary.
 * CLI: hook JSON on stdin; exit 2 with the reason on stderr blocks the call.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRulePath } from './rule-paths.mjs';
import { parseCommand } from './shell.mjs';

export { splitCommand } from './shell.mjs';

/** @typedef {{ allow: true } | { allow: false, reason: string }} Verdict */
/** @typedef {import('./shell.mjs').Segment} Segment */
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
export const isActive = (env) => env.HARNESS_AUTONOMOUS === '1';

/** Words without which a shell command cannot do anything the git/gh/curl rules block. */
const GUARDED = /(^|[^\w.-])(git|gh|curl|wget)(?![\w-])|api\.github\.com|credential/;
/** @param {string} text */
const guarded = (text) => GUARDED.test(text.replace(/\\\n/g, '').replace(/['"\\]/g, '').toLowerCase());
const SUBSTITUTION = /\$\(|`|<\(|>\(/;
const HAS_EXPANSION = /[$`]/;
const READ_VIA_GH_READ = 'read issue and PR text only through bin/gh-read.mjs (author filter).';
const NO_MERGE = 'agents never merge; the automerge workflow merges after review.';

// ---------------------------------------------------------------------------------------------
// Protected paths (rule files, .git, user configuration)
// ---------------------------------------------------------------------------------------------

const HOME_PROTECTED = [
  /^\.claude(\/|$)/, /^\.gitconfig$/, /^\.config\/git(\/|$)/, /^\.config\/gh(\/|$)/, /^\.bashrc$/, /^\.profile$/, /^\.zshrc$/,
];
/** Names a glob in a write command is tested against. */
const GLOB_CANDIDATES = [
  'CLAUDE.md', 'LEITLINIE.md', '.claude', '.github', '.git', 'LICENSE', 'NOTICE', 'CODEOWNERS', 'app.json',
  'app.config.js', 'eas.json', '.mcp.json', 'src-tauri',
];

/** @param {Deps} deps */
const home = (deps) => deps.env.HOME || homedir();
/** @param {string} from @param {string} to */
function inside(from, to) {
  const rel = path.relative(from, to);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
}

/** Why an agent must not change this absolute path, or null. @param {string} abs @param {Deps} deps */
function protectedReason(abs, deps) {
  const rel = inside(deps.projectDir, abs);
  if (rel) {
    if (isRulePath(rel)) return `${rel} is a rule file; agents never change rule files.`;
    if (/(^|\/)\.git(\/|$)/i.test(rel)) return 'agents never change .git/ directly; use git commands.';
  }
  const relHome = inside(home(deps), abs);
  if (relHome && HOME_PROTECTED.some((r) => r.test(relHome))) return `~/${relHome} is user configuration; agents never change it.`;
  return null;
}

/** @param {string} glob */
function globToRegex(glob) {
  const body = glob.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${body}$`, 'i');
}

/** Why a shell command must not write this path, or null. @param {string} p @param {Ctx} ctx */
function pathProblem(p, ctx) {
  if (HAS_EXPANSION.test(p)) return `spell the path "${p}" out literally so the guard can check it.`;
  const expanded = p === '~' || p.startsWith('~/') ? home(ctx.deps) + p.slice(1) : p;
  if (/[*?[]/.test(expanded)) {
    const dir = path.posix.dirname(expanded);
    if (/[*?[]/.test(dir)) return `spell the directories in "${p}" out literally.`;
    const re = globToRegex(path.posix.basename(expanded));
    for (const name of GLOB_CANDIDATES.filter((n) => re.test(n))) {
      const reason = protectedReason(path.resolve(ctx.cwd, dir, name), ctx.deps);
      if (reason) return reason;
    }
    return null;
  }
  return protectedReason(path.resolve(ctx.cwd, expanded), ctx.deps);
}

const WRITE_REDIRECT = /^(>|>>|>\||&>|&>>|<>)$/;
/** @param {{ op: string, target: string }} r */
const writesFile = (r) => WRITE_REDIRECT.test(r.op) || (r.op === '>&' && !/^(\d+|-)$/.test(r.target));

const WRITE_COMMANDS = new Set(['rm', 'mv', 'cp', 'ln', 'tee', 'chmod', 'truncate', 'sed']);
const WRITE_VALUE_OPTIONS = /^(-t|--target-directory|-S|--suffix|-s|--size|-r|--reference|-e|--expression|-f|--file)$/;

/** rm, mv, cp, ln, tee, chmod, truncate and sed -i on protected paths. @param {string} name @param {string[]} args @param {Ctx} ctx @returns {Verdict} */
function checkWriteCommand(name, args, ctx) {
  if (name === 'sed' && !args.some((a) => /^--in-place/.test(a) || /^-[^-]*i/.test(a))) return ALLOW;
  /** @type {string[]} */
  const positional = [];
  /** @type {string | null} */
  let targetDir = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--target-directory=')) targetDir = a.slice(a.indexOf('=') + 1);
    else if (a.startsWith('-') && a !== '-') {
      const valueOption = name === 'chmod' ? a === '--reference' : WRITE_VALUE_OPTIONS.test(a);
      if (valueOption) {
        if (a === '-t' || a === '--target-directory') targetDir = args[i + 1] ?? '';
        i += 1;
      }
    } else positional.push(a);
  }
  let paths = positional;
  if (name === 'cp' || name === 'ln' || name === 'mv') {
    const dest = targetDir ?? positional.at(-1) ?? '';
    const sources = targetDir === null ? positional.slice(0, -1) : positional;
    paths = [dest, ...sources.map((s) => path.posix.join(dest, path.posix.basename(s)))];
    if (name === 'mv') paths.push(...sources);
  }
  for (const p of paths) {
    const problem = pathProblem(p, ctx);
    if (problem) return deny(problem);
  }
  return ALLOW;
}

// ---------------------------------------------------------------------------------------------
// Shell commands
// ---------------------------------------------------------------------------------------------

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

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
const EVALUATORS = new Set(['eval', 'parallel', 'watch']);
const INTERPRETER = /^(node|nodejs|python[\d.]*|perl|ruby|deno|bun|php)$/;
const INLINE_CODE = /^(-e|-p|-pe|-ep|-c|--eval|--print)(=|$)/;
const NODE_VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader']);
const XARGS_OPTIONS_WITH_VALUE = new Set(['-I', '-i', '-n', '-P', '-L', '-l', '-s', '-d', '-E', '-e', '-a']);

/**
 * @typedef {object} Ctx
 * @property {string} cwd
 * @property {boolean} guardedCommand the whole command contains a guarded word
 * @property {boolean} pipes the command contains a pipe
 * @property {Deps} deps
 */

/** @param {Segment} segment @param {Ctx} ctx @returns {Verdict} */
function checkSegment(segment, ctx) {
  for (const r of segment.redirects) {
    const problem = writesFile(r) ? pathProblem(r.target, ctx) : null;
    if (problem) return deny(problem);
  }
  const { words, assignments } = stripPrefixes(segment.words);
  if (words.length === 0) return ALLOW;
  const name = path.basename(words[0]);
  const args = words.slice(1);
  const raw = segment.raw;
  const unsafeName = /[$`*?{}[\]]/.test(words[0]) && words[0] !== '[' && words[0] !== '[[';
  if (unsafeName) return deny(`spell the command name out literally (not "${words[0]}") so the guard can check it.`);
  for (const a of assignments) {
    if (guarded(a.value)) return deny(`do not put git, gh or curl commands into ${a.name}=…; run them directly.`);
    if ((name === 'git' || name === 'gh') && RISKY_ENV.test(a.name) && !SAFE_ENV_VALUES.has(a.value)) {
      return deny(`${a.name}=… is not allowed in front of ${name}.`);
    }
  }
  if (WRITE_COMMANDS.has(name)) {
    const verdict = checkWriteCommand(name, args, ctx);
    if (!verdict.allow) return verdict;
  }
  if (name === 'git') return checkGit(args, raw, ctx);
  if (name === 'gh') return checkGh(args, raw, ctx);
  if (name === 'curl' || name === 'wget') return checkCurl(raw);
  const why = `run git, gh and curl directly, not through ${name}, so the guard can check them.`;
  if (SHELLS.has(name)) {
    if (!/^-[a-z]*c[a-z]*$/.test(args[0] ?? '')) return deny(`running ${name} on a script or on piped input is not allowed; run the commands directly.`);
    return ctx.guardedCommand ? deny(why) : ALLOW;
  }
  if (name === 'source' || name === '.') return deny(`${name} is not allowed; run the commands directly.`);
  if (EVALUATORS.has(name)) return ctx.guardedCommand ? deny(why) : ALLOW;
  if (INTERPRETER.test(name)) {
    const verdict = checkInterpreter(name, args, segment.stdin);
    if (!verdict.allow) return verdict;
    if (/^node(js)?$/.test(name) && !args.some((a) => INLINE_CODE.test(a))) return ALLOW;
  }
  if (name === 'base64' && ctx.pipes && args.some((a) => /^(--decode|-[a-zA-Z]*[dD])$/.test(a))) {
    return deny('base64 -d in a pipeline is not allowed.');
  }
  if (name === 'xargs') return checkInner(xargsCommand(args), ctx, why);
  if (name === 'find') {
    const exec = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
    if (exec >= 0) return checkInner(args.slice(exec + 1), ctx, why);
  }
  if (guarded(raw) && !harmless(name, args)) return deny(why);
  return ALLOW;
}

/** An interpreter must run a named program, never code read from stdin. */
/** @param {string} name @param {string[]} args @param {boolean} stdin @returns {Verdict} */
function checkInterpreter(name, args, stdin) {
  /** @type {string | null} */
  let program = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (INLINE_CODE.test(a) || a === '-m') {
      program = a;
      break;
    }
    if (NODE_VALUE_OPTIONS.has(a)) i += 1;
    else if (a === '-' || !a.startsWith('-')) {
      program = a;
      break;
    }
  }
  if (program === '-' || program === '/dev/stdin' || (stdin && program === null)) {
    return deny(`${name} must run a named script, not code from piped input.`);
  }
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
/** Config keys agents may set; every other key may run commands or redirect pushes. */
const SAFE_CONFIG_KEYS = new Set(['user.name', 'user.email', 'core.editor']);
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
const EXPANSION_SENSITIVE = new Set(['push', 'config', 'submodule', 'bisect', 'rebase', 'fetch', 'pull', 'clone', 'ls-remote', 'archive', 'remote']);
const PATH_SUBCOMMANDS = new Set(['checkout', 'restore', 'rm', 'mv']);
const PATH_VALUE_OPTIONS = new Set(['-b', '-B', '--orphan', '-s', '--source', '--conflict', '--pathspec-from-file']);

/** `-c key=value`: only user.name, user.email and core.editor=true. @param {string} kv */
function safeConfigPair(kv) {
  const eq = kv.indexOf('=');
  const key = (eq < 0 ? kv : kv.slice(0, eq)).toLowerCase();
  if (key === 'core.editor') return kv.slice(eq + 1) === 'true';
  return SAFE_CONFIG_KEYS.has(key);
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
    if (opt === '-c' && !safeConfigPair(value)) return deny(`git -c ${value.split('=')[0]} is not allowed (only user.name, user.email, core.editor=true).`);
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
  const subCtx = { ...ctx, cwd: dir };
  if (sub === 'config') return checkGitConfig(rest);
  if (['clone', 'submodule', 'worktree'].includes(sub)) {
    for (let j = 0; j < rest.length; j += 1) {
      const [opt, attached] = rest[j].startsWith('--') ? rest[j].split(/=(.*)/s) : [rest[j], undefined];
      if ((opt === '-c' || opt === '--config') && !safeConfigPair(attached ?? rest[j + 1] ?? '')) {
        return deny(`git ${sub} --config is not allowed (only user.name, user.email, core.editor=true).`);
      }
    }
  }
  if (sub === 'grep' && rest.some((a) => /^--open-files-in-pager/.test(a) || /^-[^-]*O/.test(a))) {
    return deny('git grep -O runs a command; it is not allowed.');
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
  if (PATH_SUBCOMMANDS.has(sub)) {
    for (let j = 0; j < rest.length; j += 1) {
      if (PATH_VALUE_OPTIONS.has(rest[j])) j += 1;
      else if (rest[j] !== '--' && !rest[j].startsWith('-')) {
        const problem = pathProblem(rest[j], subCtx);
        if (problem) return deny(problem);
      }
    }
  }
  if (sub === 'push') return checkPush(rest, dir, ctx.deps);
  return ALLOW;
}

const CONFIG_READ = /^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l|get|list|--show-origin|--show-scope|--name-only)$/;
const CONFIG_VALUE_OPTIONS = new Set(['--file', '-f', '--blob', '--type', '--default', '--comment']);

/** Reads are allowed; writes only to SAFE_CONFIG_KEYS. @param {string[]} args @returns {Verdict} */
function checkGitConfig(args) {
  if (args.some((a) => /^(-e|--edit|edit)$/.test(a))) return deny('git config --edit opens an editor; it is not allowed.');
  if (args.some((a) => CONFIG_READ.test(a))) return ALLOW;
  /** @type {string[]} */
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (CONFIG_VALUE_OPTIONS.has(args[i])) i += 1;
    else if (!args[i].startsWith('-')) positional.push(args[i]);
  }
  if (positional[0] === 'set' || positional[0] === 'unset') positional.shift();
  if (positional.length <= 1) return ALLOW; // reading one key (or --unset of a safe key below)
  const [key, value] = positional;
  return safeConfigPair(`${key}=${value}`) ? ALLOW : deny(`git config ${key} is not allowed (only user.name, user.email, core.editor true).`);
}

const PUSH_LONG_OPTIONS = new Set([
  '--set-upstream', '--verbose', '--quiet', '--progress', '--no-progress', '--no-verify', '--verify',
  '--dry-run', '--porcelain', '--atomic', '--no-atomic', '--push-option', '--repo', '--ipv4', '--ipv6',
]);

/**
 * Destinations must be branches: `HEAD`, `HEAD:claude/…`, `…:refs/heads/claude/…`, or a bare
 * `claude/…` that is the current branch (a bare name could also be a tag).
 * @param {string[]} args @param {string} dir @param {Deps} deps @returns {Verdict}
 */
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
  /** @type {string | null | undefined} */
  let current;
  const branch = () => {
    if (current === undefined) {
      try {
        current = deps.currentBranch(dir);
      } catch {
        current = null;
      }
    }
    return current;
  };
  const noBranch = 'could not read the current branch; push with HEAD:refs/heads/claude/….';
  if (refspecs.length === 0) refspecs.push('HEAD');
  for (const spec of refspecs) {
    if (spec.startsWith('+')) return deny('force refspecs (+…) are not allowed.');
    if (spec.startsWith(':')) return deny('deleting remote branches is not allowed.');
    if (/[{}*?[\]~^]/.test(spec)) return deny(`spell the refspec "${spec}" out literally.`);
    const colon = spec.indexOf(':');
    const src = colon < 0 ? spec : spec.slice(0, colon);
    const dst = colon < 0 ? null : spec.slice(colon + 1);
    if (dst !== null && dst.startsWith('refs/heads/claude/')) continue;
    if (dst !== null && (src === 'HEAD' || src === '@') && dst.startsWith('claude/')) continue;
    if (dst === null && (src === 'HEAD' || src === '@' || src === branch() || src === `refs/heads/${branch()}`)) {
      const name = branch();
      if (name === null) return deny(noBranch);
      if (name.startsWith('claude/')) continue;
      return deny(`the current branch "${name}" is no claude/… branch; agents push only claude/… branches.`);
    }
    if (dst === null && src.startsWith('refs/heads/claude/')) continue;
    return deny(`agents push only claude/… branches: use HEAD, HEAD:claude/… or refs/heads/claude/…, not "${spec}".`);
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
  config: ['list'],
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
  if (group === 'pr' && sub === 'review' && rest.some((a) => /^--approve(=|$)/.test(a) || /^-[^-]*a/.test(a))) {
    return deny('agents never approve pull requests.');
  }
  if (group === 'auth' && (sub !== 'status' || rest.some((a) => /^--show-token(=|$)/.test(a) || /^-[^-]*t/.test(a)))) {
    return deny(`gh auth ${sub} is not allowed (credentials).`);
  }
  if (!Object.hasOwn(GH_ALLOWED, group)) return deny(`gh ${group} is not allowed for agents.`);
  const allowed = GH_ALLOWED[/** @type {keyof typeof GH_ALLOWED} */ (group)];
  if (allowed && !allowed.includes(sub)) return deny(`gh ${group} ${sub} is not allowed for agents (settings, releases, secrets).`);
  if ((group === 'issue' || group === 'pr') && sub === 'edit' && rest.some((a) => /^--body(-file)?(=|$)/.test(a) || /^-[bF]/.test(a))) {
    return deny('agents never edit issue or PR bodies; add the revision as a new comment.');
  }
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

const API_SHORT_VALUE = new Set(['X', 'f', 'F', 'H', 'q', 't', 'p']);
const API_SHORT_BOOL = new Set(['i']);
/** @type {Record<string, string>} */
const API_LONG_VALUE = {
  '--method': 'X', '--raw-field': 'f', '--field': 'F', '--header': 'H', '--jq': 'q', '--template': 't',
  '--preview': 'p', '--input': 'input', '--cache': 'cache', '--hostname': 'hostname',
};
const API_LONG_BOOL = new Set(['--include', '--paginate', '--silent', '--slurp', '--verbose']);

/** Parses gh api options like pflag does (clusters such as -iXPATCH included). @param {string[]} args */
function parseApi(args) {
  /** @type {string | null} */
  let method = null;
  /** @type {string | null} */
  let input = null;
  /** @type {string[]} */
  const positional = [];
  /** @type {{ flag: string, key: string, value: string }[]} */
  const fields = [];
  /** @param {string} flag @param {string} value */
  const take = (flag, value) => {
    if (flag === 'X') method = value.toUpperCase();
    else if (flag === 'input') input = value;
    else if (flag === 'f' || flag === 'F') {
      const eq = value.indexOf('=');
      fields.push({ flag, key: eq < 0 ? value : value.slice(0, eq), value: eq < 0 ? '' : value.slice(eq + 1) });
    }
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a : a.slice(0, eq);
      if (Object.hasOwn(API_LONG_VALUE, name)) take(API_LONG_VALUE[name], eq < 0 ? args[++i] ?? '' : a.slice(eq + 1));
      else if (!API_LONG_BOOL.has(name) || eq >= 0) return { error: `unknown gh api option ${name}` };
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j += 1) {
        if (API_SHORT_BOOL.has(a[j])) continue;
        if (!API_SHORT_VALUE.has(a[j])) return { error: `unknown gh api option -${a[j]}` };
        take(a[j], j + 1 < a.length ? a.slice(j + 1) : args[++i] ?? '');
        break;
      }
      continue;
    }
    positional.push(a);
  }
  return { method, positional, fields, input };
}

const R = 'repos/[^/]+/[^/]+';
/** GET endpoints agents may read directly; everything else may carry text by other people. */
const READABLE = [
  `${R}`, `${R}/pulls/\\d+/files`, `${R}/commits(/[^/]+(/(check-runs|status|statuses))?)?`, `${R}/actions(/.*)?`,
  `${R}/milestones(/\\d+)?`, `${R}/labels`, `${R}/contents(/.*)?`, `${R}/branches(/.*)?`, `${R}/compare/.+`,
  `${R}/check-runs(/.*)?`, `${R}/check-suites(/.*)?`, `${R}/git(/.*)?`, 'user',
].map((p) => new RegExp(`^${p}$`, 'i'));
const SETTINGS = new RegExp(`^${R}(/.+)?/(rulesets|secrets|protection|hooks|keys)(/|$)`, 'i');

/** @param {string[]} args @param {Ctx} ctx @returns {Verdict} */
function checkApi(args, ctx) {
  const parsed = parseApi(args);
  if ('error' in parsed) return deny(`${parsed.error}; the guard cannot check this gh api call.`);
  const { method: explicit, positional, fields, input } = parsed;
  if (positional.length === 0) return ALLOW;
  if (positional.length > 1) return deny('gh api takes one endpoint.');
  if (positional[0].includes('#')) return deny('gh api endpoints must not contain #.');
  const endpoint = positional[0].replace(/^https:\/\/api\.github\.com\//i, '').replace(/^\/+/, '').split('?')[0];
  if (endpoint.endsWith('/')) return deny('gh api endpoints must not end with /.');
  const method = explicit ?? (fields.length > 0 || input !== null ? 'POST' : 'GET');
  if (/^graphql$/i.test(endpoint)) return deny('gh api graphql is not allowed; use REST endpoints (and gh-read for issue/PR text).');
  const literal = endpoint.replace(/\{(owner|repo|branch)\}/g, 'x');
  if (/[%\\{}\s]|(^|\/)\.\.?(\/|$)|\/\/|:owner|:repo/.test(literal)) {
    return deny('spell the gh api endpoint out literally, without escapes or dot segments.');
  }
  if (SETTINGS.test(literal)) return deny('rulesets, secrets, branch protection, hooks and keys belong to the founder.');
  if (/(^|\/)merges?(\/|$)/i.test(literal)) return deny(NO_MERGE);
  if (method === 'GET' || method === 'HEAD') {
    return READABLE.some((r) => r.test(literal)) ? ALLOW : deny(`gh api ${endpoint} is not on the guard's read list; ${READ_VIA_GH_READ}`);
  }
  if (endpoint !== literal) return deny('spell owner and repo out in gh api writes, without {owner}/{repo}.');
  let repo;
  try {
    repo = ctx.deps.repo();
  } catch {
    return deny('could not read the origin repository; gh api writes are blocked.');
  }
  const writable = new RegExp(`^repos/${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(issues|pulls|labels|milestones)(/|$)`, 'i');
  if (!writable.test(endpoint)) return deny(`gh api writes are allowed only on issues, pulls, labels and milestones of ${repo}.`);
  if (/\/(issues|pulls)\/comments\/\d+$/i.test(endpoint) && method !== 'POST') return deny('agents never edit or delete comments.');
  if (/\/pulls\/\d+\/reviews\/\d+(\/.*)?$/i.test(endpoint) && !/\/events$/i.test(endpoint) && method !== 'POST') {
    return deny('agents never edit, delete or dismiss reviews.');
  }
  if (/\/(issues|pulls)\/\d+$/i.test(endpoint) && method !== 'POST' && (input !== null || fields.some((f) => f.key === 'body'))) {
    return deny('agents never edit issue or PR bodies; add the revision as a new comment.');
  }
  if (fields.some((f) => f.key === 'event' && /^approve$/i.test(f.value))) return deny('agents never approve pull requests.');
  if (/\/reviews(\/|$)/i.test(endpoint)) {
    if (input !== null) return deny('send reviews with -f fields, not --input.');
    if (fields.some((f) => f.key === 'event' && !/^(COMMENT|REQUEST_CHANGES)$/i.test(f.value))) {
      return deny('a review event must be literally COMMENT or REQUEST_CHANGES.');
    }
  }
  for (const f of fields) {
    if (f.flag === 'F' && f.value.startsWith('@')) {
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
  if (![ctx.deps.projectDir, tmpdir(), '/tmp'].some((r) => inside(r, abs) !== null)) {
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
  if (/issue|pull_request/i.test(name) && /update|edit|write/i.test(name) && !/create/i.test(name) && 'body' in toolInput && toolInput.method !== 'create') {
    return deny('agents never edit issue or PR bodies; add the revision as a new comment.');
  }
  if (/^pull_request_read$/i.test(name) && /^get_(diff|files|status)$/.test(String(toolInput.method ?? ''))) return ALLOW;
  if (MCP_TEXT_READ.test(name) && !MCP_CODE_READ.test(name)) return deny(READ_VIA_GH_READ);
  return ALLOW;
}

/** @param {Record<string, any>} toolInput @param {Deps} deps @returns {Verdict} */
function checkFileEdit(toolInput, deps) {
  const file = toolInput.file_path ?? toolInput.notebook_path;
  if (typeof file !== 'string' || file === '') return deny('the guard could not read the file path.');
  const reason = protectedReason(path.resolve(deps.projectDir, file), deps);
  return reason ? deny(reason) : ALLOW;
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
  const { segments, bodies, pipes } = parseCommand(command);
  if (bodies.some(guarded)) return deny('a heredoc that mentions git, gh or curl cannot be checked; write the file with the Write tool.');
  for (const segment of segments) {
    const verdict = checkSegment(segment, { cwd, guardedCommand, pipes, deps });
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
  if (/^mcp__/i.test(tool) && /github/i.test(tool)) return checkMcp(tool, toolInput);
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
