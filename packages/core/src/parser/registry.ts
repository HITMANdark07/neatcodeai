/**
 * Adapter registry — minimal singleton-style lookup for getting the
 * `LanguageAdapter` responsible for a given node/path. Used by the MCP
 * format layer (and future rule engine) so it doesn't have to parse
 * `node.extra` directly to answer "what decorators does this have?".
 *
 * Currently single-language (TypeScript only). When Python lands, register
 * a `PythonAdapter` here and lookups happen by `node.file_path` matching.
 *
 * The registry is intentionally tiny — just a list of adapters consulted
 * in order. Future MCP tool surfaces can pass the adapters they care
 * about explicitly; this registry is only the convenience default for
 * read-only lookups (no parsing needed).
 */

import { TypeScriptAdapter } from './typescript.js';
import type { LanguageAdapter } from './language-adapter.js';
import { nodeLanguage } from '../util/language.js';
import type { NodeRow } from '../schema/types.js';

let DEFAULTS: LanguageAdapter[] | null = null;

/**
 * Lazily-built default adapters. We keep instances around (rather than
 * constructing per-call) so calls into ts-morph don't pay the constructor
 * cost on the read-only annotation path. These are used in isolated mode
 * (no shared Project) — fine for `getAnnotations` which only consults
 * `node.extra`, not the AST.
 */
export function defaultAdapters(): LanguageAdapter[] {
  if (!DEFAULTS) {
    DEFAULTS = [new TypeScriptAdapter()];
  }
  return DEFAULTS;
}

/**
 * Find the adapter whose `matches(filePath)` returns true for the given
 * node's file path. Returns the first registered adapter that claims the
 * file, or null if none does (e.g. a Go file in a registry that only has
 * TypeScript). Callers should treat null as "no language-specific
 * helpers available for this node" and behave conservatively.
 */
export function adapterFor(
  node: { file_path: string } | NodeRow,
  adapters: LanguageAdapter[] = defaultAdapters(),
): LanguageAdapter | null {
  for (const a of adapters) {
    if (a.matches(node.file_path)) return a;
  }
  // Defensive: also try language detection in case the file_path is
  // unusual (no extension, virtual path) — keeps this helper aligned
  // with `nodeLanguage` for foreign-language nodes.
  const lang = nodeLanguage(node);
  if (lang === 'unknown') return null;
  return null;
}
