import type { NodeInsert, EdgeInsert, NodeRow } from '../schema/types.js';

export interface ParsedFile {
  nodes: NodeInsert[];
  edges: EdgeInsert[];
}

/**
 * Annotation arguments captured per annotation. The shape mirrors
 * TypeScript's `extra.decorator_args`, but the concept is general:
 * Python's `@app.route('/x')`, Java's `@RequestMapping(path="/x")`,
 * Kotlin's `@GetMapping("/x")` all carry argument values that rule
 * authors care about. Languages without annotations (Go, C, Bash)
 * always return `[]`.
 */
export interface AnnotationArgs {
  name: string;
  args: string[];
}

/**
 * Input for batch-mode parsing. The path is the absolute filesystem path
 * (so the adapter can resolve tsconfig/imports), the source is the
 * already-read content (so the adapter doesn't re-read disk).
 */
export interface BatchInput {
  path: string;
  source: string;
}

/**
 * Output of batch-mode parsing — keyed by the same `path` the caller passed
 * in. Files that failed to parse should map to a ParsedFile with empty
 * `nodes`/`edges` (callers track failures via persistence layer).
 */
export type BatchOutput = Map<string, ParsedFile>;

/**
 * Adapter contract for plugging in additional languages.
 *
 * # What an adapter MUST do
 *
 * - `matches(filePath)`: true iff the adapter wants to parse this file.
 *   Two adapters claiming the same file is undefined behaviour — order
 *   adapters in IndexOptions deliberately, first-match wins.
 *
 * - `parse(filePath, source, repoRoot)`: parse a single file in isolation
 *   and return all nodes + edges. Used by the validate_diff hot path
 *   where cross-file resolution isn't required. Must NOT mutate any
 *   shared state — adapters need to be safe for concurrent per-file calls.
 *
 * # What an adapter SHOULD do
 *
 * - Emit `qualified_name` as repo-relative POSIX (`apps/api/foo.ts::Foo.bar`).
 * - Emit `calls` edges for resolvable function/method invocations. Use
 *   confidence:
 *     - EXTRACTED — symbol fully resolved to an in-repo declaration.
 *     - INFERRED — couldn't resolve the symbol; bare-name target.
 *     - AMBIGUOUS — multiple valid resolutions; rules built only on
 *       AMBIGUOUS edges are NEVER enforced by the validator.
 * - Skip targets that resolve into node_modules / language stdlib —
 *   those just pollute the graph.
 *
 * # What an adapter MAY do
 *
 * - Implement `parseBatch(repoRoot, files)` for batch-mode indexing where
 *   cross-file context matters. The default per-file path (calling `parse`
 *   in a loop) works fine if the adapter doesn't need shared resolution
 *   state. TypeScript implements this to set up multi-tsconfig
 *   ts-morph Projects with cross-file symbol resolution.
 *
 * - Emit language-specific node/edge kinds via `extra` JSON. The schema
 *   columns are polymorphic; consumers (MCP tools) gate language-specific
 *   logic via `nodeLanguage()`.
 */
export interface LanguageAdapter {
  matches(filePath: string): boolean;

  /**
   * Parse a single file in isolation. No cross-file resolution. Must be
   * safe to call concurrently — used by validate_diff on the hot path.
   */
  parse(filePath: string, source: string, repoRoot: string): ParsedFile;

  /**
   * Optional batch-mode parsing for indexRepo. When implemented, indexRepo
   * collects all files an adapter claims and hands them off as a batch.
   * Adapters can use this to set up shared resolution state (TypeScript
   * Projects, Python type-checking sessions, etc.) that's expensive to
   * recreate per-file.
   *
   * If unimplemented, indexRepo falls back to calling `parse` per file.
   */
  parseBatch?(repoRoot: string, files: BatchInput[]): BatchOutput;

  /**
   * Return the annotation/decorator/attribute names attached to this node.
   *
   * Language-neutral semantics:
   *   - TypeScript / JavaScript → decorator names (`@Controller`, `@Get`).
   *   - Python                   → decorator names (`@app.route`).
   *   - Java / Kotlin            → annotation names (`@Override`, `@GetMapping`).
   *   - Go / C / Bash            → always `[]` — no concept of annotations.
   *
   * The rule engine calls this instead of parsing `node.extra` directly,
   * so v0.1.1's primitives (`annotation-required` etc.) work for any
   * future adapter without rewriting checkers.
   *
   * Implementations MUST be defensive: malformed or missing `extra` JSON
   * returns `[]`, never throws. The return list contains only `string`s.
   */
  getAnnotations(node: NodeRow): string[];

  /**
   * Same concept as `getAnnotations`, but with the captured argument
   * values per annotation. For TypeScript this maps to
   * `extra.decorator_args` produced by the parser; other adapters
   * implement the equivalent of their own annotation arg capture.
   *
   * Languages without annotations return `[]`. Implementations MUST be
   * defensive — malformed entries are dropped rather than thrown.
   */
  getAnnotationArgs(node: NodeRow): AnnotationArgs[];
}
