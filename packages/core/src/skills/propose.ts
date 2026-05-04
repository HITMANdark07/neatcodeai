/**
 * Local rule-language classifier + best-effort structured extractor.
 *
 * Per PRD §rule-sources, neetcode intercepts user prompts containing
 * rule-language ("must", "never", "always", "from now on", "no longer",
 * "ban", "forbid", "require", "should") and proposes a structured
 * candidate the user confirms. No LLM in the hot path — this is keyword
 * + regex pattern matching.
 *
 * The extractor handles a small set of canonical phrasings; anything
 * else falls through with `proposed_rule: null` and the agent shows the
 * detected fragment to the user as a hint that they could phrase it
 * more directly.
 */

import type {
  AnnotationForbiddenCandidate,
  DecoratorRequiredCandidate,
  EdgeForbiddenCandidate,
  FolderNamingConventionCandidate,
  ImportForbiddenCandidate,
  NamingPatternCandidate,
  SkillCandidate,
} from './types.js';
import { isOptedIn, proposeViaLlm } from './llm-fallback/index.js';

const RULE_LANGUAGE =
  /\b(?:must|never|always|forbid|forbidden|ban|require|requires|required|should|need\s+to|needs\s+to|have\s+to|has\s+to|from\s+now\s+on|no\s+longer|going\s+forward)\b/i;

export interface ProposeResult {
  /** True iff the prompt contains rule-language. */
  detected: boolean;
  /**
   * Extracted structured candidate, if a known phrasing matched. Null
   * when language was detected but extraction couldn't structure it —
   * the agent should ask the user to rephrase.
   */
  proposed_rule: SkillCandidate | null;
  /** Short status message the agent can surface to the user. */
  message: string;
}

/**
 * Local classifier + structured extractor. Returns:
 *   - { detected: false }         — no rule-language; ignore.
 *   - { detected: true, rule: X } — matched a known phrasing.
 *   - { detected: true, rule: null, message: "..." } — language but no match.
 */
/**
 * Options for the async classifier path. Used by `proposeRuleFromPromptAsync`
 * to opt into the LLM fallback (off by default; gated by env var or explicit
 * `allowLlmFallback: true`).
 */
export interface ProposeOptions {
  /** When true, fall back to an LLM call if all regex extractors miss. */
  allowLlmFallback?: boolean;
  /** Repo root used to locate the cache + telemetry log. Required when
   *  `allowLlmFallback` is true. */
  repoRoot?: string;
  /** Override the API key (defaults to `process.env.ANTHROPIC_API_KEY`). */
  apiKey?: string;
  /** Inject a fetch impl (used by tests; defaults to global `fetch`). */
  fetchImpl?: typeof fetch;
  /** Read the env directly. Defaults to `process.env`. Helps unit tests. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Async wrapper around `proposeRuleFromPrompt` that adds an opt-in LLM
 * fallback. Behavior:
 *   1. Run the sync extractor pipeline. If it returns a structured rule,
 *      return it as-is — LLM is never called.
 *   2. Otherwise, if rule-language was detected AND the user opted in
 *      (`opts.allowLlmFallback` or `NEETCODE_LLM_FALLBACK=1`), call the
 *      LLM fallback. The LLM output is schema-validated; failures return
 *      `proposed_rule: null` (same as the regex miss).
 *   3. Otherwise, return the sync result unchanged.
 *
 * The fallback never runs for prompts where rule-language wasn't detected.
 * That's by design — random conversational text shouldn't hit the API.
 */
export async function proposeRuleFromPromptAsync(
  prompt: string,
  opts: ProposeOptions = {},
): Promise<ProposeResult> {
  const sync = proposeRuleFromPrompt(prompt);
  if (sync.proposed_rule) return sync;
  if (!sync.detected) return sync;

  const env = opts.env ?? process.env;
  const optedIn = opts.allowLlmFallback ?? isOptedIn(env);
  if (!optedIn) return sync;

  if (!opts.repoRoot) {
    return {
      ...sync,
      message: sync.message + ' (LLM fallback skipped — repoRoot not provided)',
    };
  }

  const llm = await proposeViaLlm(prompt, {
    repoRoot: opts.repoRoot,
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
  });
  if (llm.candidate) {
    return {
      detected: true,
      proposed_rule: llm.candidate,
      message: `Proposed rule (LLM fallback, source=${llm.source}): ${llm.candidate.id}.`,
    };
  }
  return sync;
}

export function proposeRuleFromPrompt(prompt: string): ProposeResult {
  // Try extractors first. They have specific subject/verb structures and
  // rarely false-match on conversational text. If any structures the rule,
  // detected is implicitly true regardless of whether the prompt happens to
  // contain a RULE_LANGUAGE keyword (e.g. "standardize on @X for every Y
  // method" is prescriptive but contains no must/should/never).
  const tried: Array<(p: string) => SkillCandidate | null> = [
    extractMethodAnnotationRequired,
    extractAnnotationForbidden,
    extractImportForbidden,
    extractEdgeForbidden,
    extractDecoratorRequired,
    extractNamingPattern,
    extractFolderNaming,
  ];
  for (const fn of tried) {
    const r = fn(prompt);
    if (r) {
      return {
        detected: true,
        proposed_rule: r,
        message: `Proposed rule: ${r.id}. Confirm with \`neetcode skills accept ${r.id}\`.`,
      };
    }
  }

  // Nothing structured. Fall back to the keyword sniffer for the
  // "detected but couldn't extract" signal.
  if (!RULE_LANGUAGE.test(prompt)) {
    return { detected: false, proposed_rule: null, message: 'No rule-language detected.' };
  }
  return {
    detected: true,
    proposed_rule: null,
    message:
      'Detected rule-language but could not structure the rule. Try one of: "all classes with @X must have @Y", "classes with @X should end with Y", "files in <folder>/ must end with .<ext>".',
  };
}

/**
 * Patterns matched (case-insensitive):
 *   "never import from packages/internal"
 *   "files in apps/api/** must not import from packages/internal/**"
 *   "<source-glob> must not import from <target-glob>"
 *   "<source-glob> should never import <target-glob>"
 *   "<source-glob> can not import from <target-glob>"
 *   "<source-glob> are forbidden from importing <target-glob>"
 *   "forbid imports from <target-glob> in <source-glob>"
 *
 * The `*`/`/` characters within glob captures are preserved as-is. If the
 * source isn't given (just "never import from X"), default to "**" — match
 * every file.
 */
function extractImportForbidden(prompt: string): ImportForbiddenCandidate | null {
  // A glob fragment: any non-whitespace ending with optional trailing slash.
  // Allowed chars: letters, digits, /, *, -, _, ., @, ~, |, ?
  const GLOB = '([A-Za-z0-9/_\\-.*@~|?]+)';
  const FILES = '(?:files?|paths?|imports?|code)';

  const patterns: Array<{ re: RegExp; sourceFromMatch: 'all' | number; targetFromMatch: number }> = [
    // "files in <src> must not import from <tgt>" — most specific, try first
    {
      re: new RegExp(
        `\\b${FILES}\\s+(?:in|under|inside)\\s+${GLOB}\\s+(?:must|should|need(?:s)?\\s+to|ha(?:ve|s)\\s+to)\\s+(?:not|never)\\s+import(?:s)?(?:\\s+from)?\\s+${GLOB}`,
        'i',
      ),
      sourceFromMatch: 1,
      targetFromMatch: 2,
    },
    // "<src> must not import from <tgt>" / "<src> should never import <tgt>"
    {
      re: new RegExp(
        `${GLOB}\\s+(?:must|should|need(?:s)?\\s+to|ha(?:ve|s)\\s+to)\\s+(?:not|never)\\s+import(?:s)?(?:\\s+from)?\\s+${GLOB}`,
        'i',
      ),
      sourceFromMatch: 1,
      targetFromMatch: 2,
    },
    // Source-less form: "never import from X" → source="**". Tried after the
    // source-bearing forms so phrases like "<X> should never import <Y>" don't
    // get reduced to source="**" by accident.
    {
      re: new RegExp(`\\bnever\\s+import(?:s)?(?:\\s+(?:from|of))?\\s+${GLOB}`, 'i'),
      sourceFromMatch: 'all',
      targetFromMatch: 1,
    },
    // "forbid imports from <tgt> in <src>" → captures (target, source)
    {
      re: new RegExp(
        `\\b(?:forbid|ban)\\s+imports?\\s+(?:from|of)\\s+${GLOB}\\s+(?:in|inside|within)\\s+${GLOB}`,
        'i',
      ),
      sourceFromMatch: 2,
      targetFromMatch: 1,
    },
    // "<src> are forbidden from importing <tgt>" / "is banned from importing"
    {
      re: new RegExp(
        `${GLOB}\\s+(?:are|is)\\s+(?:forbidden|banned)\\s+from\\s+import(?:ing|s)?\\s+${GLOB}`,
        'i',
      ),
      sourceFromMatch: 1,
      targetFromMatch: 2,
    },
  ];

  for (const { re, sourceFromMatch, targetFromMatch } of patterns) {
    const m = re.exec(prompt);
    if (!m) continue;
    const source = sourceFromMatch === 'all' ? '**' : normalizeGlob(m[sourceFromMatch]!);
    const target = normalizeGlob(m[targetFromMatch]!);
    if (!isPlausibleGlob(source) || !isPlausibleGlob(target)) continue;
    if (source === target) continue;
    return {
      id: `import-forbidden:${source}->${target}`,
      primitive: 'import-forbidden',
      description: `Files matching ${source} must not import from ${target}`,
      when: { source_glob: source },
      must: { target_glob_forbidden: target },
      evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
      confidence: 'low',
    };
  }
  return null;
}

/** Normalize a captured glob fragment: strip trailing slashes, drop wrapping
 *  quotes if present (handled by regex char class but defensive), normalize
 *  bare folder names by appending `/**` when no glob char is present. */
function normalizeGlob(g: string): string {
  let s = g.trim().replace(/^["']|["']$/g, '');
  // Strip a single trailing slash for consistency.
  if (s.endsWith('/')) s = s.slice(0, -1);
  // If it looks like a bare folder (no `*` and contains a `/`), expand to `<dir>/**`.
  if (!s.includes('*') && s.includes('/') && !s.includes('.')) {
    s = `${s}/**`;
  }
  return s;
}

/** Drop noise captures (single-word common nouns) that aren't real globs. */
function isPlausibleGlob(g: string): boolean {
  if (g.length === 0) return false;
  const noise = new Set([
    'files', 'file', 'this', 'that', 'them', 'us', 'something', 'anything',
    'everything', 'nothing', 'here', 'there', 'directly', 'them', 'it',
  ]);
  if (noise.has(g.toLowerCase())) return false;
  return true;
}

/**
 * Patterns matched (case-insensitive). Forbidden-edge phrasings:
 *   "<X> classes must not call <Y> classes"          → edge_kind=calls, source kind=class+@X, target kind=class+@Y
 *   "<X>s must not depend on <Y>s"                   → calls (depend → calls in v0.1)
 *   "controllers must not extend repositories"       → extends
 *   "controllers must not implement <Y> interface"   → implements
 *   "<X> classes are forbidden from calling <Y>"     → calls
 *
 * The classifier maps natural verbs to edge kinds:
 *   call/depend on → calls
 *   extend         → extends
 *   implement      → implements
 *   provide        → provides
 *   inject         → injects
 *
 * The plural noun is normalized to a parent annotation (e.g., "controllers"
 * → @Controller). Multi-word target descriptors aren't supported.
 */
function extractEdgeForbidden(prompt: string): EdgeForbiddenCandidate | null {
  const VERB_TO_EDGE: Record<string, EdgeForbiddenCandidate['must']['edge_kind_forbidden']> = {
    call: 'calls',
    calls: 'calls',
    calling: 'calls',
    'depend on': 'calls',
    'depends on': 'calls',
    extend: 'extends',
    extends: 'extends',
    extending: 'extends',
    implement: 'implements',
    implements: 'implements',
    implementing: 'implements',
    inject: 'injects',
    injects: 'injects',
    injecting: 'injects',
    provide: 'provides',
    provides: 'provides',
    providing: 'provides',
  };

  // Verbs alternation, ordered with multi-word forms first so they match before
  // their single-word variants.
  const verbAlt = [
    'depends on', 'depend on',
    'calling', 'calls', 'call',
    'extending', 'extends', 'extend',
    'implementing', 'implements', 'implement',
    'injecting', 'injects', 'inject',
    'providing', 'provides', 'provide',
  ].map(escapeRe).join('|');

  const MODAL = '(?:must|should|need(?:s)?\\s+to|ha(?:ve|s)\\s+to)';
  const NEG = '(?:not|never)';

  const patterns: Array<{ re: RegExp; layout: 'plural' | 'forbidden-from' | 'at-deco' }> = [
    // "controllers must not call repositories" — plural-noun → annotation form
    {
      re: new RegExp(
        `\\b([A-Za-z][\\w]*)s\\s+${MODAL}\\s+${NEG}\\s+(${verbAlt})\\s+([A-Za-z][\\w]*)s?`,
        'i',
      ),
      layout: 'plural',
    },
    // "@Controller classes must not call @Repository classes"
    {
      re: new RegExp(
        `@([A-Z][\\w]*)\\s+class(?:es)?\\s+${MODAL}\\s+${NEG}\\s+(${verbAlt})\\s+@?([A-Z][\\w]*)\\s+class(?:es)?`,
        'i',
      ),
      layout: 'at-deco',
    },
    // "controllers are forbidden from calling repositories"
    {
      re: new RegExp(
        `\\b([A-Za-z][\\w]*)s\\s+(?:are|is)\\s+(?:forbidden|banned)\\s+from\\s+(${verbAlt})\\s+([A-Za-z][\\w]*)s?`,
        'i',
      ),
      layout: 'forbidden-from',
    },
  ];

  for (const { re, layout } of patterns) {
    const m = re.exec(prompt);
    if (!m) continue;
    const sourceNoun = m[1]!;
    const verb = m[2]!.toLowerCase();
    const targetNoun = m[3]!;
    const edge = VERB_TO_EDGE[verb];
    if (!edge) continue;
    const sourceDeco = layout === 'at-deco'
      ? normalizeAnnotationName(sourceNoun)
      : nounToAnnotation(singularize(sourceNoun));
    const targetDeco = nounToAnnotation(singularize(targetNoun));
    if (!sourceDeco || !targetDeco) continue;
    if (sourceDeco === targetDeco) continue; // self-rule
    return {
      id: `edge-forbidden:${sourceDeco}-${edge}->${targetDeco}`,
      primitive: 'edge-forbidden',
      description: `${sourceDeco} classes must not ${edge.replace(/s$/, '')} ${targetDeco} classes`,
      when: { kind: 'class', decorators_include: [sourceDeco] },
      must: {
        edge_kind_forbidden: edge,
        target_kind: 'class',
        target_decorators_include: [targetDeco],
      },
      evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
      confidence: 'low',
    };
  }
  return null;
}

/** Convert a singular plural-base noun (e.g., "controllers" caught as "controller")
 *  into a PascalCase annotation name. Returns null if it doesn't look like an
 *  identifier-shaped noun. */
function nounToAnnotation(noun: string): string | null {
  if (!/^[A-Za-z][\w]*$/.test(noun)) return null;
  // Already PascalCase or acronym — pass through normalizer.
  return normalizeAnnotationName(noun);
}

/** Crude singularizer covering the common code-noun plurals.
 *   repositories → repository (ies → y)
 *   services     → service    (es after consonant cluster except s/x/z/sh/ch)
 *   controllers  → controller (s)
 *  Acronyms (≤3 chars) and already-singular nouns are returned unchanged. */
function singularize(s: string): string {
  if (s.length <= 3) return s;
  if (/[^aeiou]ies$/i.test(s)) return s.slice(0, -3) + 'y';
  if (/(?:[^aeiou]s|x|z|sh|ch)es$/i.test(s)) return s.slice(0, -2);
  if (/s$/i.test(s)) return s.slice(0, -1);
  return s;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Patterns matched (case-insensitive). Forbidden-annotation phrasings:
 *   "all classes with @X must NOT have @Y"
 *   "@X classes should never have @Y"
 *   "forbid @Y on @X classes"
 *   "@X classes are forbidden from having @Y"
 *
 * The forbidden-decorator family always carries an explicit negation
 * marker (never / not / forbidden / forbid / banned / ban), which is what
 * differentiates it from `extractDecoratorRequired`.
 */
function extractAnnotationForbidden(prompt: string): AnnotationForbiddenCandidate | null {
  const MODAL = '(?:must|should|need(?:s)?\\s+to|ha(?:ve|s)\\s+to)';
  const ADV = '(?:\\s+(?:also|always|definitely|now|going\\s+forward))?';
  // Negation token between the modal and the action verb. Required.
  const NEG = '(?:not|never)';
  const ACTION = '(?:have|use|include|carry|own)';

  const patterns: RegExp[] = [
    // "classes with @X must not have @Y" / "all classes with @X should never use @Y"
    new RegExp(
      `\\b(?:all|every)?\\s*class(?:es)?\\s+with\\s+@?([A-Z][\\w]*)\\s+${MODAL}${ADV}\\s+${NEG}\\s+${ACTION}\\s+@?([A-Z][\\w]*)`,
      'i',
    ),
    // "@X classes must not have @Y" / "@X classes should never carry @Y"
    new RegExp(
      `@([A-Z][\\w]*)\\s+class(?:es)?\\s+${MODAL}${ADV}\\s+${NEG}\\s+${ACTION}\\s+@?([A-Z][\\w]*)`,
      'i',
    ),
    // "forbid @Y on @X classes" / "ban @Y on @X classes"
    /\b(?:forbid|ban)\s+@?([A-Z][\w]*)\s+(?:on|for)\s+@?([A-Z][\w]*)\s+class(?:es)?/i,
    // "@X classes are forbidden from having @Y" / "@X classes are banned from carrying @Y"
    new RegExp(
      `@([A-Z][\\w]*)\\s+class(?:es)?\\s+(?:are|is)\\s+(?:forbidden|banned)\\s+(?:from|to)\\s+(?:${ACTION}|having|carrying|using|including)\\s+@?([A-Z][\\w]*)`,
      'i',
    ),
  ];

  for (const re of patterns) {
    const m = re.exec(prompt);
    if (!m) continue;
    let trigger: string;
    let forbidden: string;
    if (re.source.startsWith('\\b(?:forbid')) {
      // "forbid @Y on @X classes" → forbidden=Y, trigger=X (reversed capture order)
      forbidden = normalizeAnnotationName(m[1]!);
      trigger = normalizeAnnotationName(m[2]!);
    } else {
      trigger = normalizeAnnotationName(m[1]!);
      forbidden = normalizeAnnotationName(m[2]!);
    }
    if (trigger === forbidden) continue; // useless self-rule
    return {
      id: `annotation-forbidden:${trigger}>>!${forbidden}`,
      primitive: 'annotation-forbidden',
      description: `Classes with @${trigger} must not also carry @${forbidden}`,
      when: { kind: 'class', decorators_include: [trigger] },
      must: { annotation_absent: forbidden },
      evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
      confidence: 'low',
    };
  }
  return null;
}

/**
 * Patterns matched (case-insensitive). The shared `MODAL_VERB` group
 * tolerates one optional adverb between the modal and the action verb
 * — so "must have", "must also have", "should always have", and
 * "must definitely have" all match the same way.
 *
 * Supported phrasings:
 *   "all classes with @X must have @Y"
 *   "classes with @X must also have @Y"
 *   "every class with @X should always use @Y"
 *   "@X classes must have @Y"
 *   "require Y on X classes"
 */
function extractDecoratorRequired(prompt: string): DecoratorRequiredCandidate | null {
  // (must|should|need(s) to|have to)  +  optional adverb  +  (have|use|include|carry|own)
  const MODAL = '(?:must|should|need(?:s)?\\s+to|ha(?:ve|s)\\s+to)';
  const ADV = '(?:\\s+(?:also|always|definitely|absolutely|now|going\\s+forward))?';
  const ACTION = '(?:have|use|include|carry|own|require)';

  const patterns: RegExp[] = [
    new RegExp(
      `\\b(?:all|every)?\\s*class(?:es)?\\s+with\\s+@?([A-Z][\\w]*)\\s+${MODAL}${ADV}\\s+${ACTION}\\s+@?([A-Z][\\w]*)`,
      'i',
    ),
    new RegExp(
      `@([A-Z][\\w]*)\\s+class(?:es)?\\s+${MODAL}${ADV}\\s+${ACTION}\\s+@?([A-Z][\\w]*)`,
      'i',
    ),
    /\b(?:require|requires)\s+@?([A-Z][\w]*)\s+(?:on|for)\s+@?([A-Z][\w]*)\s+class(?:es)?/i, // "require Foo on Bar classes"
  ];

  for (const re of patterns) {
    const m = re.exec(prompt);
    if (!m) continue;
    let trigger: string;
    let required: string;
    if (re.source.startsWith('\\b(?:require')) {
      // "require X on Y classes" → required=X, trigger=Y
      required = normalizeAnnotationName(m[1]!);
      trigger = normalizeAnnotationName(m[2]!);
    } else {
      trigger = normalizeAnnotationName(m[1]!);
      required = normalizeAnnotationName(m[2]!);
    }
    if (trigger === required) continue; // useless self-rule
    return {
      id: `decorator-required:${trigger}->${required}`,
      primitive: 'decorator-required',
      description: `Classes with @${trigger} should also have @${required}`,
      when: { kind: 'class', decorators_include: [trigger] },
      must: { decorator: required },
      evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
      confidence: 'low',
    };
  }
  return null;
}

/**
 * Patterns matched (case-insensitive):
 *   "every controller method must have @Throttle"
 *   "all controller methods need to use @UseGuards"
 *   "@Controller methods must have @Throttle"
 *   "controller methods should always include @ApiTags"
 *   "every method on @Controller classes must have @Throttle"
 *
 * Maps to a method-scoped decorator-required rule using
 * `parent_has_annotation` so the engine checks the enclosing class's
 * annotations rather than the method's. The trigger noun is normalized to
 * PascalCase ("controller" → "Controller") so the rule matches the
 * canonical decorator name.
 */
function extractMethodAnnotationRequired(prompt: string): DecoratorRequiredCandidate | null {
  const MODAL = '(?:must|should|need(?:s)?\\s+to|ha(?:ve|s)\\s+to|should\\s+be)';
  const ADV = '(?:\\s+(?:also|always|definitely|absolutely|now|going\\s+forward))?';
  // Action verbs covering "X must have @Y", "X should be documented with @Y",
  // "X must be annotated with @Y" — including the implicit "be" form when MODAL
  // already consumed it (the pattern allows " be " inside MODAL via "should be").
  const ACTION = '(?:have|use|include|carry|own|require|documented\\s+with|annotated\\s+with|decorated\\s+with)';

  // Refuse compound parent subjects ("controller and resolver method" /
  // "controller or service methods") — emitting a single-parent rule from a
  // compound subject would silently misrepresent intent. The schema only
  // models AND-of-annotations, not OR; let the user split into two rules
  // explicitly.
  if (
    /\b\w+\s+(?:and|or)\s+\w+\s+(?:methods?|class(?:es)?|endpoints?|route\s+handlers?)\b/i.test(prompt)
  ) {
    return null;
  }

  const patterns: RegExp[] = [
    // "every/all <X> method(s) <modal> <action> @Y"
    new RegExp(
      `\\b(?:all|every)?\\s*@?([A-Za-z][\\w]*)\\s+methods?\\s+${MODAL}${ADV}\\s+${ACTION}\\s+@?([A-Z][\\w]*)`,
      'i',
    ),
    // "method(s) on @X classes <modal> <action> @Y"
    new RegExp(
      `\\bmethods?\\s+on\\s+@?([A-Za-z][\\w]*)\\s+class(?:es)?\\s+${MODAL}${ADV}\\s+${ACTION}\\s+@?([A-Z][\\w]*)`,
      'i',
    ),
    // "every/all method(s) on @X classes <modal> <action> @Y"
    new RegExp(
      `\\b(?:all|every)\\s+methods?\\s+on\\s+@?([A-Za-z][\\w]*)\\s+class(?:es)?\\s+${MODAL}${ADV}\\s+${ACTION}\\s+@?([A-Z][\\w]*)`,
      'i',
    ),
    // Synonym pattern: "every/all (API )?endpoint(s) | route handler(s) <modal> <action> @Y"
    // Maps the synonym to parent_has_annotation:[Controller] since these phrases
    // canonically refer to controller methods in HTTP frameworks (NestJS, Express, etc.).
    new RegExp(
      `\\b(?:all|every)?\\s*(?:api\\s+)?(?:endpoints?|route\\s+handlers?)\\s+${MODAL}${ADV}\\s+${ACTION}\\s+@?([A-Z][\\w]*)`,
      'i',
    ),
    // "standardize on @Y for (every|all) <X> method(s)" — decree-style phrasing
    // where the required decorator appears before the subject. Captures (required, parent).
    new RegExp(
      `\\bstandardize\\s+on\\s+@?([A-Z][\\w]*)\\s+for\\s+(?:all|every)\\s+@?([A-Za-z][\\w]*)\\s+methods?`,
      'i',
    ),
  ];

  for (const re of patterns) {
    const m = re.exec(prompt);
    if (!m) continue;
    let parent: string;
    let required: string;
    if (re.source.startsWith('\\bstandardize')) {
      // "standardize on @Y for every <X> method" — captures (required, parent).
      required = normalizeAnnotationName(m[1]!);
      parent = normalizeAnnotationName(m[2]!);
    } else if (m.length === 2) {
      // Synonym pattern (endpoints / route handlers) — single capture, implicit Controller parent.
      parent = 'Controller';
      required = normalizeAnnotationName(m[1]!);
    } else {
      // Standard patterns — (parent, required).
      parent = normalizeAnnotationName(m[1]!);
      required = normalizeAnnotationName(m[2]!);
    }
    if (parent === required) continue; // useless self-rule
    return {
      id: `decorator-required:method:${parent}>>${required}`,
      primitive: 'decorator-required',
      description: `Methods of @${parent} classes should have @${required}`,
      when: { kind: 'method', parent_has_annotation: [parent] },
      must: { decorator: required },
      evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
      confidence: 'low',
    };
  }
  return null;
}

/**
 * Normalize a captured decorator/annotation name to its canonical form.
 *
 *   "controller"  → "Controller"   (lowercase noun → capitalize first)
 *   "Controller"  → "Controller"   (already canonical, untouched)
 *   "ApiTags"     → "ApiTags"      (PascalCase preserved)
 *   "CONTROLLER"  → "Controller"   (SHOUT normalized for ≥4-char all-caps tokens)
 *   "API"         → "API"          (short acronyms left alone — likely intentional)
 *
 * The 4-char threshold is heuristic: NestJS-style decorators are typically
 * PascalCase words ≥4 chars (Controller, UseGuards, Throttle, Resolver), while
 * 2–3-char all-caps tokens (API, DTO, URL) are usually intentional acronyms
 * even inside a decorator name. We err on preserving short acronyms.
 */
function normalizeAnnotationName(s: string): string {
  if (s.length === 0) return s;
  if (s.length >= 4 && /^[A-Z]+$/.test(s)) {
    return s.charAt(0) + s.slice(1).toLowerCase();
  }
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Patterns matched:
 *   "classes with @X must end with Y"
 *   "classes with @X should end with Y"
 *   "@X classes should end in Y"
 *   "all <Suffix> classes must have @Y" — handled by decorator extractor
 */
function extractNamingPattern(prompt: string): NamingPatternCandidate | null {
  const MODAL = '(?:must|should|need(?:s)?\\s+to|ha(?:ve|s)\\s+to)';
  const ADV = '(?:\\s+(?:also|always|definitely|now|going\\s+forward))?';
  // Optional filler phrase between "end with/in" and the actual suffix token,
  // so phrasings like "end with the word Foo" / "end with the suffix Foo" /
  // "end with a name like Foo" capture "Foo", not "the".
  const FILLER = '(?:\\s+(?:the|a|an)\\s+(?:word|suffix|string|name|token)(?:\\s+like)?)?';
  const patterns: RegExp[] = [
    new RegExp(
      `class(?:es)?\\s+with\\s+@?([A-Z][\\w]*)\\s+${MODAL}${ADV}\\s+end\\s+(?:with|in)${FILLER}\\s+["']?([A-Za-z_][\\w]*)`,
      'i',
    ),
    new RegExp(
      `@([A-Z][\\w]*)\\s+class(?:es)?\\s+${MODAL}${ADV}\\s+end\\s+(?:with|in)${FILLER}\\s+["']?([A-Za-z_][\\w]*)`,
      'i',
    ),
    // Verbose form where the modal is hoisted upstream:
    //   "we should make all classes with @X end with Y"
    //   "let's make classes with @X end with Y"
    // No inner modal between the trigger and "end with"; the imperative "make"
    // verb supplies the prescriptive force.
    new RegExp(
      `\\bmake\\s+(?:all\\s+)?class(?:es)?\\s+with\\s+@?([A-Z][\\w]*)\\s+end\\s+(?:with|in)${FILLER}\\s+["']?([A-Za-z_][\\w]*)`,
      'i',
    ),
  ];

  for (const re of patterns) {
    const m = re.exec(prompt);
    if (!m) continue;
    const trigger = normalizeAnnotationName(m[1]!);
    const suffix = normalizeAnnotationName(m[2]!);
    return {
      id: `naming-pattern:${trigger}->suffix:${suffix}`,
      primitive: 'naming-pattern',
      description: `Classes with @${trigger} should end with "${suffix}"`,
      when: { kind: 'class', decorators_include: [trigger] },
      must: { name_suffix: suffix },
      evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
      confidence: 'low',
    };
  }
  return null;
}

/**
 * Patterns matched:
 *   "files in <folder>/ must end with .<ext>"
 *   "files in <folder>/ should end with <suffix>"
 *   "anything in <folder> must be named *.<ext>"
 */
function extractFolderNaming(prompt: string): FolderNamingConventionCandidate | null {
  const MODAL = '(?:must|should|need(?:s)?\\s+to|ha(?:ve|s)\\s+to)';
  const ADV = '(?:\\s+(?:also|always|definitely|now|going\\s+forward))?';
  const patterns: RegExp[] = [
    new RegExp(
      `files?\\s+in\\s+["']?([\\w-]+)\\/?["']?\\s+(?:folders?\\s+)?${MODAL}${ADV}\\s+end\\s+(?:with|in)\\s+["']?(\\.[A-Za-z0-9.]+)`,
      'i',
    ),
    new RegExp(
      `anything\\s+in\\s+["']?([\\w-]+)\\/?["']?\\s+(?:folders?\\s+)?${MODAL}${ADV}\\s+(?:be\\s+)?(?:named\\s+)?\\*?(\\.[A-Za-z0-9.]+)`,
      'i',
    ),
  ];
  for (const re of patterns) {
    const m = re.exec(prompt);
    if (!m) continue;
    const folder = m[1]!;
    const suffix = m[2]!;
    return {
      id: `folder-naming:${folder}->${suffix}`,
      primitive: 'folder-naming-convention',
      description: `Files in ${folder}/ folders should end with "${suffix}"`,
      when: { folder },
      must: { file_suffix: suffix },
      evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
      confidence: 'low',
    };
  }
  return null;
}
