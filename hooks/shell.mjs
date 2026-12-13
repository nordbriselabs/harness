// @ts-check
/**
 * Shell parsing for the guard hook. It is a conservative tokenizer, not a full shell parser:
 * the guard blocks whatever it cannot split safely.
 */

/**
 * @typedef {object} Segment
 * @property {string[]} words words with quotes removed, without redirections
 * @property {string} raw the segment text, to look for `$` and backticks
 * @property {{ op: string, target: string }[]} redirects
 * @property {boolean} stdin reads piped or redirected input
 */

/**
 * Splits a command into segments at unquoted `;`, `|`, `&`, `(`, `)` and newlines. Drops
 * comments, records redirections and skips the bodies of quoted heredocs (returned in
 * `bodies`). `((…))` is kept as one word; `<`/`>` inside `[[ … ]]` and `let` are no redirections.
 * @param {string} command
 * @returns {{ segments: Segment[], bodies: string[], pipes: boolean }}
 */
export function parseCommand(command) {
  const text = command.replace(/\\\n/g, '');
  /** @type {Segment[]} */
  const segments = [];
  /** @type {string[]} */
  const bodies = [];
  let pipes = false;
  /** @type {string[]} */
  let words = [];
  let word = '';
  let inWord = false;
  let quotedWord = false;
  let raw = '';
  /** @type {string | null} */
  let quote = null;
  /** @type {{ op: string, target: string }[]} */
  let redirects = [];
  let stdin = false;
  /** @type {string | null} */
  let redirectOp = null; // waiting for its target word
  let noRedirect = false; // inside [[ … ]] or let
  /** @type {{ delim: string, quoted: boolean, strip: boolean }[]} */
  let heredocs = [];

  const endWord = () => {
    if (inWord) {
      if (redirectOp) {
        if (redirectOp.startsWith('<<') && !redirectOp.startsWith('<<<')) {
          heredocs.push({ delim: word, quoted: quotedWord, strip: redirectOp === '<<-' });
        } else redirects.push({ op: redirectOp, target: word });
        redirectOp = null;
      } else {
        words.push(word);
        if (!quotedWord && (word === '[[' || (word === 'let' && words.length === 1))) noRedirect = true;
        if (!quotedWord && word === ']]') noRedirect = false;
      }
    }
    word = '';
    inWord = false;
    quotedWord = false;
  };
  const endSegment = (piped = false) => {
    endWord();
    if (words.length > 0 || redirects.length > 0) segments.push({ words, raw: raw.trim(), redirects, stdin });
    words = [];
    raw = '';
    redirects = [];
    redirectOp = null;
    noRedirect = false;
    stdin = piped;
    if (piped) pipes = true;
  };
  /** Skips the bodies of pending quoted heredocs after the newline at `i`; returns the new index. */
  const skipHeredocs = (/** @type {number} */ i) => {
    const pending = heredocs;
    heredocs = [];
    if (pending.length === 0 || pending.some((h) => !h.quoted)) return i; // unquoted: parse the body
    let pos = i + 1;
    for (const h of pending) {
      const start = pos;
      let bodyEnd = text.length;
      while (pos <= text.length) {
        const end = text.indexOf('\n', pos);
        const line = text.slice(pos, end < 0 ? text.length : end);
        const lineStart = pos;
        pos = end < 0 ? text.length + 1 : end + 1;
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) {
          bodyEnd = lineStart;
          break;
        }
      }
      bodies.push(text.slice(start, bodyEnd));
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
    if (c === '(' && text[i + 1] === '(') {
      let depth = 0;
      let j = i;
      for (; j < text.length; j += 1) {
        if (text[j] === '(') depth += 1;
        else if (text[j] === ')' && --depth === 0) break;
      }
      const chunk = text.slice(i, j + 1);
      word += chunk;
      raw += chunk;
      inWord = true;
      i = j;
      continue;
    }
    if (!noRedirect && (c === '<' || c === '>' || (c === '&' && text[i + 1] === '>'))) {
      if (inWord && !quotedWord && /^\d+$/.test(word)) {
        word = '';
        inWord = false;
      } else endWord();
      let op = c;
      while (i + 1 < text.length && /[<>&|-]/.test(text[i + 1])) op += text[++i];
      raw += op;
      if (op.startsWith('<')) stdin = true;
      redirectOp = op;
      continue;
    }
    if (c === '\n') {
      endSegment();
      i = skipHeredocs(i);
      continue;
    }
    if (c === '|') {
      if (text[i + 1] === '|') {
        endSegment();
        i += 1;
      } else {
        endSegment(true);
        if (text[i + 1] === '&') i += 1;
      }
      continue;
    }
    if (c === '&' && text[i + 1] === '&') {
      endSegment();
      i += 1;
      continue;
    }
    if (c === ';' || c === '&' || c === '(' || c === ')') {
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
  return { segments, bodies, pipes };
}

/** @param {string} command @returns {Segment[]} */
export const splitCommand = (command) => parseCommand(command).segments;
