/**
 * LLM-backed candidate-rule mining.
 *
 * The heuristic miner (`derive`) proposes rules from co-occurrence and
 * suffix observations. It's deterministic and fast but limited to patterns
 * the algorithms know how to look for. The agent miner sends a compact
 * graph snapshot to a Haiku-class model and lets it propose rules across
 * the full primitive set — including `import-forbidden` and `edge-forbidden`
 * which the heuristic miner doesn't currently emit.
 *
 * Output is schema-bound (validated via the same Zod schema as the LLM
 * fallback), so the rest of the system can't tell whether a candidate came
 * from heuristics or the LLM. The `confidence: 'low'` marker is forced —
 * the user always reviews before accepting.
 */

import { z } from 'zod';
import type { Database } from '../schema/database.js';
import type { SkillCandidate } from './types.js';
import { SKILL_CANDIDATE_SCHEMA } from './llm-fallback/schema.js';
import { getDecorators } from './decorators-util.js';

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_MODEL = 'claude-haiku-4-5-20251001';
const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_TIMEOUT_MS = 30_000; // derivation can take longer than fallback

export interface DeriveWithAgentOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Cap on how many candidates the agent may propose. Default 20. */
  maxCandidates?: number;
}

export interface DeriveWithAgentResult {
  candidates: SkillCandidate[];
  /** Where the result came from. 'error' = no API key, HTTP failed, or schema-invalid output. */
  source: 'llm' | 'error';
  latency_ms: number;
}

/**
 * Compact graph snapshot — small enough to fit comfortably in a model
 * context, dense enough that the LLM can propose meaningful rules.
 */
export interface GraphSnapshot {
  total_classes: number;
  total_methods: number;
  total_files: number;
  /** [decorator, class_count] pairs, sorted desc by count. Top 30. */
  decorators_on_classes: Array<[string, number]>;
  /** [decorator, method_count] pairs, sorted desc by count. Top 30. */
  decorators_on_methods: Array<[string, number]>;
  /** Pairs of decorators that co-occur on the same class, ≥ 5 occurrences. */
  decorator_pairs_on_classes: Array<[string, string, number]>;
  /** [folder_name, file_count] for any leaf folder with ≥ 3 files. */
  folder_distribution: Array<[string, number]>;
  /** Top 30 class name suffixes (last-CamelCase-segment), with counts. */
  class_name_suffixes: Array<[string, number]>;
}

export async function deriveWithAgent(
  db: Database,
  opts: DeriveWithAgentOptions = {},
): Promise<DeriveWithAgentResult> {
  const apiKey = opts.apiKey ?? process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) {
    return { candidates: [], source: 'error', latency_ms: 0 };
  }

  const snapshot = buildGraphSnapshot(db);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const model = opts.model ?? DEFAULT_MODEL;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxCandidates = opts.maxCandidates ?? 20;

  const start = performance.now();
  let raw: string;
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
        max_tokens: 4096,
        system: buildSystemPrompt(maxCandidates),
        messages: [{ role: 'user', content: formatSnapshot(snapshot) }],
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!response.ok) {
      return { candidates: [], source: 'error', latency_ms: performance.now() - start };
    }
    const json = (await response.json()) as { content?: Array<{ type: string; text?: string }> };
    raw = json.content?.find((b) => b.type === 'text')?.text ?? '';
  } catch {
    return { candidates: [], source: 'error', latency_ms: performance.now() - start };
  }

  const candidates = parseAndValidateCandidateArray(raw, maxCandidates);
  return { candidates, source: 'llm', latency_ms: performance.now() - start };
}

export function buildSystemPrompt(maxCandidates: number): string {
  return `You mine codebase conventions from a graph snapshot. Output JSON ONLY — no prose, no code fences. \
Output a JSON ARRAY of SkillCandidate objects (zero or more, capped at ${maxCandidates}). \
Empty array is fine; do not invent rules without strong evidence in the snapshot.

A SkillCandidate is one of six primitives. Each has the shape:

{
  "id": "<stable-id>",
  "primitive": "<primitive>",
  "description": "<one short sentence>",
  "when": { ... },
  "must": { ... },
  "evidence": { "observed_in": <int>, "total_matches": <int>, "coverage": <float in [0,1]> },
  "confidence": "low"
}

Always set confidence to "low" — the user reviews before accepting.

Primitives:

1. "decorator-required" — when:{kind,decorators_include}, must:{decorator}
   id "decorator-required:<Trigger>-><Required>"
   Use when ≥95% of classes with @X also have @Y.

2. "annotation-forbidden" — when:{kind:"class",decorators_include:[X]}, must:{annotation_absent:Y}
   id "annotation-forbidden:<Trigger>>>!<Forbidden>"
   Use when @X classes never (or almost never) carry @Y, AND @Y exists elsewhere in the repo.

3. "import-forbidden" — when:{source_glob}, must:{target_glob_forbidden}
   id "import-forbidden:<source-glob>-><target-glob>"
   Use ONLY if folder layout strongly suggests an import boundary (e.g., apps/api never imports from apps/web).

4. "edge-forbidden" — when:{kind:"class",decorators_include}, must:{edge_kind_forbidden, target_kind, target_decorators_include}
   id "edge-forbidden:<Source>-<edge>-><Target>"
   edge_kind_forbidden ∈ {calls,extends,implements,injects,provides,imports_module}
   Use ONLY if the snapshot suggests a layer boundary (e.g., controllers never inject @Repository directly).

5. "naming-pattern" — when:{kind:"class",decorators_include}, must:{name_suffix}
   id "naming-pattern:<Trigger>->suffix:<Suffix>"
   Use when ≥90% of @X classes share a name suffix.

6. "folder-naming-convention" — when:{folder}, must:{file_suffix}
   id "folder-naming:<folder>-><.suffix>"
   Use when ≥90% of files in a leaf folder share a suffix like ".service.ts".

Bias toward HIGH-PRECISION proposals: under-propose rather than overpropose. \
A bad rule is more expensive than a missed one because the user has to reject it. \
Output only the JSON array — nothing else.`;
}

export function formatSnapshot(s: GraphSnapshot): string {
  const lines: string[] = [];
  lines.push(`Repository graph snapshot:`);
  lines.push(`- Files: ${s.total_files}, Classes: ${s.total_classes}, Methods: ${s.total_methods}`);
  lines.push('');
  lines.push(`Top decorators on classes (decorator → class count):`);
  for (const [d, n] of s.decorators_on_classes) lines.push(`  @${d} → ${n}`);
  lines.push('');
  lines.push(`Top decorators on methods (decorator → method count):`);
  for (const [d, n] of s.decorators_on_methods) lines.push(`  @${d} → ${n}`);
  lines.push('');
  lines.push(`Decorator co-occurrence on classes (A + B → count):`);
  for (const [a, b, n] of s.decorator_pairs_on_classes) lines.push(`  @${a} + @${b} → ${n}`);
  lines.push('');
  lines.push(`Folder distribution (leaf folder → file count):`);
  for (const [f, n] of s.folder_distribution) lines.push(`  ${f}/ → ${n} files`);
  lines.push('');
  lines.push(`Class name suffixes (suffix → count):`);
  for (const [suf, n] of s.class_name_suffixes) lines.push(`  …${suf} → ${n}`);
  return lines.join('\n');
}

export function buildGraphSnapshot(db: Database): GraphSnapshot {
  const classes = [
    ...db.queryNodes({ kind: 'class' }),
    ...db.queryNodes({ kind: 'nest_module' }),
  ];
  const methods = db.queryNodes({ kind: 'method' });
  const files = db.queryNodes({ kind: 'file' });

  // Decorator histograms
  const classDecorCount = new Map<string, number>();
  const pairs = new Map<string, number>();
  for (const c of classes) {
    const decs = getDecorators(c);
    for (const d of decs) classDecorCount.set(d, (classDecorCount.get(d) ?? 0) + 1);
    for (let i = 0; i < decs.length; i++) {
      for (let j = i + 1; j < decs.length; j++) {
        const a = decs[i]!;
        const b = decs[j]!;
        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        pairs.set(key, (pairs.get(key) ?? 0) + 1);
      }
    }
  }
  const methodDecorCount = new Map<string, number>();
  for (const m of methods) {
    for (const d of getDecorators(m)) {
      methodDecorCount.set(d, (methodDecorCount.get(d) ?? 0) + 1);
    }
  }

  // Folder distribution: parent-folder basename of each file
  const folderCount = new Map<string, number>();
  for (const f of files) {
    const segs = f.file_path.split('/');
    if (segs.length < 2) continue;
    const parent = segs[segs.length - 2]!;
    folderCount.set(parent, (folderCount.get(parent) ?? 0) + 1);
  }

  // Class name suffixes — last CamelCase segment of the class name
  const suffixCount = new Map<string, number>();
  for (const c of classes) {
    const suf = lastCamelSegment(c.name);
    if (!suf) continue;
    suffixCount.set(suf, (suffixCount.get(suf) ?? 0) + 1);
  }

  return {
    total_classes: classes.length,
    total_methods: methods.length,
    total_files: files.length,
    decorators_on_classes: topN(classDecorCount, 30),
    decorators_on_methods: topN(methodDecorCount, 30),
    decorator_pairs_on_classes: pairsToTopN(pairs, 5, 30),
    folder_distribution: topN(folderCount, 40).filter(([, n]) => n >= 3),
    class_name_suffixes: topN(suffixCount, 30),
  };
}

function topN(m: Map<string, number>, n: number): Array<[string, number]> {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function pairsToTopN(
  m: Map<string, number>,
  minCount: number,
  n: number,
): Array<[string, string, number]> {
  return [...m.entries()]
    .filter(([, c]) => c >= minCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, c]) => {
      const [a, b] = k.split('|') as [string, string];
      return [a, b, c];
    });
}

function lastCamelSegment(name: string): string {
  const matches = name.match(/[A-Z][a-z0-9]*/g);
  if (!matches || matches.length === 0) return '';
  return matches[matches.length - 1]!;
}

function parseAndValidateCandidateArray(raw: string, max: number): SkillCandidate[] {
  let body = raw.trim();
  const fence = body.match(/```(?:json)?\s*([\s\S]+?)```/);
  if (fence) body = fence[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const arraySchema = z.array(SKILL_CANDIDATE_SCHEMA).max(max);
  const result = arraySchema.safeParse(parsed);
  if (!result.success) {
    // Best-effort: keep validating items individually so a single bad item
    // doesn't lose the whole array.
    const out: SkillCandidate[] = [];
    for (const item of parsed) {
      const r = SKILL_CANDIDATE_SCHEMA.safeParse(item);
      if (r.success) {
        // Force confidence:low on every LLM-derived candidate.
        out.push({ ...(r.data as SkillCandidate), confidence: 'low' });
        if (out.length >= max) break;
      }
    }
    return out;
  }
  // Force confidence:low on every LLM-derived candidate.
  return result.data
    .slice(0, max)
    .map((c) => ({ ...(c as SkillCandidate), confidence: 'low' }));
}
