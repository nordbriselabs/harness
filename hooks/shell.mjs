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
 * comments and records redirections; `<`/`>` inside `[[ … ]]` are no redirections. Heredocs are
 * not parsed: `heredoc` reports any unquoted `<<`, and the guard denies it.
 * @param {string} command
 * @returns {{ segments: Segment[], pipes: boolean, heredoc: boolean }}
 */
export function parseCommand(command) {
  const text = command.replace(/\\\n/g, '');
  /** @type {Segment[]} */
  const segments = [];
  let pipes = false;
  let heredoc = false;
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
  let noRedirect = false; // inside [[ … ]]

  const endWord = () => {
    if (inWord) {
      if (redirectOp) {
        redirects.push({ op: redirectOp, target: word });
        redirectOp = null;
      } else {
        words.push(word);
        if (!quotedWord && word === '[[') noRedirect = true;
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
    if (c === '<' && text[i + 1] === '<') heredoc = true;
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
  return { segments, pipes, heredoc };
}

/** @param {string} command @returns {Segment[]} */
export const splitCommand = (command) => parseCommand(command).segments;
