/**
 * Derive the source language of a node from its file path. Used by
 * MCP tools to gate language-specific behaviour (decorator unfolding,
 * composite expansion, etc.) so they no-op gracefully on files from
 * other languages once non-TS adapters land.
 *
 * Returns `'unknown'` when we don't recognise the extension — callers
 * should treat that as "skip language-specific work."
 */
export type Language =
  | 'typescript'
  | 'javascript'
  | 'python'
  | 'go'
  | 'rust'
  | 'unknown';

export function languageFromPath(filePath: string): Language {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return 'javascript';
  }
  if (lower.endsWith('.py') || lower.endsWith('.pyi')) return 'python';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.rs')) return 'rust';
  return 'unknown';
}

/**
 * Convenience for checking against a NodeRow without spelling out the
 * file_path access at every call site.
 */
export function nodeLanguage(node: { file_path: string }): Language {
  return languageFromPath(node.file_path);
}
