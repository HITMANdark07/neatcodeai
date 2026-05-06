/**
 * LLM-backed fallback for `propose_rule_from_prompt`.
 *
 * Per v0.1.3 spec (`/.neetcode/specs/v0.1.3.md`), this module is invoked
 * ONLY when:
 *   1. All regex extractors in `propose.ts` returned null, AND
 *   2. The user has opted in (`NEETCODE_LLM_FALLBACK=1` or
 *      `opts.allowLlmFallback === true`).
 *
 * Output is schema-bound: the LLM must produce JSON conforming to the
 * canonical `SkillCandidate` discriminated union; anything else is rejected
 * (returns null). The LLM never invents primitives.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { SkillCandidate } from '../types.js';
import { SKILL_CANDIDATE_SCHEMA } from './schema.js';

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_MODEL = 'claude-haiku-4-5-20251001';
const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_TIMEOUT_MS = 5000;

export interface LlmFallbackOptions {
  /** Repo root used to locate cache + telemetry directories. */
  repoRoot: string;
  /** Anthropic API key. Defaults to process.env.ANTHROPIC_API_KEY. */
  apiKey?: string;
  /** Override model id. Defaults to a Haiku-class model. */
  model?: string;
  /** HTTP timeout. Defaults to 5s. */
  timeoutMs?: number;
  /** Inject a fetch implementation (used by tests to avoid live HTTP). */
  fetchImpl?: typeof fetch;
  /** Skip cache lookup (still writes cache after the call). For tests. */
  skipCacheRead?: boolean;
}

export interface LlmFallbackResult {
  candidate: SkillCandidate | null;
  /** Where the result came from. `'cache'` means no HTTP call was made. */
  source: 'cache' | 'llm' | 'invalid' | 'error';
  /** Wall-clock latency in ms (0 for cache hits — file IO only). */
  latency_ms: number;
  /** Model id used (or 'cache' on cache hit). */
  model: string;
}

/**
 * Classify a prompt via LLM, returning a structured `SkillCandidate` or null.
 * On any failure (HTTP error, schema-invalid output, missing API key) returns
 * `{ candidate: null }` rather than throwing — the regex path returning null
 * is the calling contract, and we don't escalate fallback failures.
 */
export async function proposeViaLlm(
  prompt: string,
  opts: LlmFallbackOptions,
): Promise<LlmFallbackResult> {
  const model = opts.model ?? DEFAULT_MODEL;
  const promptHash = sha256(prompt);

  // 1. Cache lookup (always, regardless of opt-in — cheap and idempotent)
  if (!opts.skipCacheRead) {
    const cached = readCache(opts.repoRoot, promptHash);
    if (cached) {
      writeTelemetry(opts.repoRoot, {
        ts: new Date().toISOString(),
        prompt_hash: promptHash,
        model: 'cache',
        source: 'cache',
        schema_valid: cached.candidate !== null,
        latency_ms: 0,
      });
      return { candidate: cached.candidate, source: 'cache', latency_ms: 0, model: 'cache' };
    }
  }

  // 2. Live LLM call
  const apiKey = opts.apiKey ?? process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) {
    return { candidate: null, source: 'error', latency_ms: 0, model };
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const start = performance.now();
  let raw: string | null = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetchImpl(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model,
        max_tokens: 512,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!response.ok) {
      const latency = performance.now() - start;
      writeTelemetry(opts.repoRoot, {
        ts: new Date().toISOString(),
        prompt_hash: promptHash,
        model,
        source: 'error',
        schema_valid: false,
        latency_ms: latency,
      });
      return { candidate: null, source: 'error', latency_ms: latency, model };
    }
    const json = (await response.json()) as { content?: Array<{ type: string; text?: string }> };
    const text = json.content?.find((b) => b.type === 'text')?.text ?? '';
    raw = text;
  } catch {
    const latency = performance.now() - start;
    writeTelemetry(opts.repoRoot, {
      ts: new Date().toISOString(),
      prompt_hash: promptHash,
      model,
      source: 'error',
      schema_valid: false,
      latency_ms: latency,
    });
    return { candidate: null, source: 'error', latency_ms: latency, model };
  }

  const latency_ms = performance.now() - start;

  // 3. Schema validation
  const candidate = parseAndValidate(raw);
  const source: LlmFallbackResult['source'] = candidate ? 'llm' : 'invalid';

  // 4. Cache the result (including null — saves a roundtrip if user repeats)
  writeCache(opts.repoRoot, promptHash, candidate);
  writeTelemetry(opts.repoRoot, {
    ts: new Date().toISOString(),
    prompt_hash: promptHash,
    model,
    source,
    schema_valid: candidate !== null,
    latency_ms,
  });

  return { candidate, source, latency_ms, model };
}

/** Parse the LLM's text output and validate against the SkillCandidate schema.
 *  Returns null on any parse or schema failure. */
function parseAndValidate(raw: string): SkillCandidate | null {
  // Tolerate code-fence-wrapped JSON.
  let body = raw.trim();
  const fenceMatch = body.match(/```(?:json)?\s*([\s\S]+?)```/);
  if (fenceMatch) body = fenceMatch[1]!.trim();
  // Tolerate the literal string "null" as a valid "couldn't classify" answer.
  if (body === 'null') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed === null) return null;
  const result = SKILL_CANDIDATE_SCHEMA.safeParse(parsed);
  return result.success ? (result.data as SkillCandidate) : null;
}

const SYSTEM_PROMPT = `You classify natural-language coding-convention statements into one of six \
structured rule primitives. Output JSON ONLY — no prose, no code fences. \
If the prompt cannot be expressed by the supported primitives, output the literal \
JSON value null.

Supported primitives (id format and required fields):

1. "decorator-required" / id "decorator-required:<Trigger>-><Required>"
   when: { kind: "class", decorators_include: ["<Trigger>"] }
   must: { decorator: "<Required>" }
   Use for "@X classes must have @Y" rules. Also for method-level via
   parent_has_annotation: kind:"method", parent_has_annotation:["<Parent>"].

2. "annotation-forbidden" / id "annotation-forbidden:<Trigger>>>!<Forbidden>"
   when: { kind: "class", decorators_include: ["<Trigger>"] }
   must: { annotation_absent: "<Forbidden>" }
   Use for "@X classes must NOT have @Y" rules.

3. "import-forbidden" / id "import-forbidden:<source-glob>-><target-glob>"
   when: { source_glob: "<glob>" }
   must: { target_glob_forbidden: "<glob>" }
   Use for "files in X must not import from Y" rules.

4. "edge-forbidden" / id "edge-forbidden:<Source>-<edge>-><Target>"
   when: { kind: "class", decorators_include: ["<Source>"] }
   must: { edge_kind_forbidden: "<edge>", target_kind: "class", target_decorators_include: ["<Target>"] }
   edge_kind_forbidden ∈ { "calls", "extends", "implements", "injects", "provides", "imports_module" }
   Use for "controllers must not call repositories" / "X must not depend on Y" rules.

5. "naming-pattern" / id "naming-pattern:<Trigger>->suffix:<Suffix>"
   when: { kind: "class", decorators_include: ["<Trigger>"] }
   must: { name_suffix: "<Suffix>" }
   Use for "@X classes should end with Y" rules.

6. "folder-naming-convention" / id "folder-naming:<folder>-><.suffix>"
   when: { folder: "<folder-basename>" }
   must: { file_suffix: "<.suffix>" }   // or array for multi-suffix
   Use for "files in X/ must end with .Y" rules.

Every output object must also include:
  description: "<one short sentence>"
  evidence: { observed_in: 0, total_matches: 0, coverage: 0 }
  confidence: "low"

Decorator/annotation names are PascalCase. Globs use ** for any path,
* for any segment chars. Output one JSON object or null. Nothing else.`;

// ---------- Cache ----------

interface CacheEntry {
  candidate: SkillCandidate | null;
  cached_at: string;
}

function cacheDir(repoRoot: string): string {
  return join(repoRoot, '.neetcode', '.llm-cache');
}

function cachePath(repoRoot: string, hash: string): string {
  return join(cacheDir(repoRoot), `${hash}.json`);
}

function readCache(repoRoot: string, hash: string): CacheEntry | null {
  const p = cachePath(repoRoot, hash);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as CacheEntry;
  } catch {
    return null;
  }
}

function writeCache(repoRoot: string, hash: string, candidate: SkillCandidate | null): void {
  const p = cachePath(repoRoot, hash);
  try {
    mkdirSync(dirname(p), { recursive: true });
    const entry: CacheEntry = { candidate, cached_at: new Date().toISOString() };
    writeFileSync(p, JSON.stringify(entry));
  } catch {
    // best-effort; cache miss next time is acceptable
  }
}

// ---------- Telemetry ----------

interface TelemetryRow {
  ts: string;
  prompt_hash: string;
  model: string;
  source: LlmFallbackResult['source'];
  schema_valid: boolean;
  latency_ms: number;
}

function writeTelemetry(repoRoot: string, row: TelemetryRow): void {
  const p = join(repoRoot, '.neetcode', 'llm-fallback.log');
  try {
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify(row) + '\n');
  } catch {
    // best-effort; telemetry isn't load-bearing
  }
}

// ---------- Utilities ----------

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Read the opt-in env flag. The MCP wrapper checks this; exposed for tests. */
export function isOptedIn(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env['NEETCODE_LLM_FALLBACK'];
  return v === '1' || v === 'true';
}

void z; // re-export keeps zod tree-shake-safe; helper for the schema module
