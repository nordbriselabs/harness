// @ts-check
/**
 * Rule files that agents never change (plan → Global Constraints). Shared by the guard hook and
 * the CI guardrails check. Paths are relative to the project root, with `/` separators.
 */
import path from 'node:path';

const RULE_PATHS = [
  /(^|\/)CLAUDE\.md$/, // any depth
  /^LEITLINIE\.md$/,
  /^\.claude(\/|$)/,
  /^\.github(\/|$)/,
  /(^|\/)LICEN[CS]E[^/]*$/, // any depth
  /^NOTICE[^/]*$/,
  /^(docs\/)?CODEOWNERS$/, // .github/CODEOWNERS is covered by .github/
  /^app\.json$/,
  /^app\.config\.[^/]+$/,
  /^eas\.json$/,
  /^src-tauri\/tauri\.conf\.json$/,
  /^\.mcp\.json$/,
];

/** @param {string} relPath @returns {boolean} */
export function isRulePath(relPath) {
  const normalized = path.posix.normalize(relPath).replace(/^(\.\/)+/, '');
  return RULE_PATHS.some((pattern) => pattern.test(normalized));
}
