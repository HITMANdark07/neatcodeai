/**
 * YAML loader for the v0.1.1 rule schema.
 *
 * Reads the file at `yamlPath` (typically `.neatcode/skills.yaml` or
 * `.neatcode/skills.local.yaml`), parses it with the `yaml` package
 * already used elsewhere in core, then validates each rule entry with
 * Zod.
 *
 * Behaviour:
 *   - Missing file → `[]`. New repos start without a skills.yaml; the
 *     loader stays graceful so callers don't need to existence-check.
 *   - Empty / whitespace-only file → `[]`.
 *   - `rules: []` → `[]`.
 *   - Invalid YAML → throws (file is corrupt; user must fix).
 *   - Top-level shape that isn't `{ rules: [...] }` → throws with a
 *     useful message naming the expected shape.
 *   - Invalid rule → throws naming the rule index plus the Zod issue
 *     path so the user can find the offending field fast.
 */

import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { ZodError } from 'zod';
import { RuleSchema, type Rule } from './types.js';

/**
 * Load and validate rules from a YAML file.
 *
 * @param yamlPath  Absolute or relative path to the YAML file.
 * @returns         Array of validated `Rule` objects (empty if the file
 *                  is missing, empty, or has `rules: []`).
 * @throws          On invalid YAML, wrong top-level shape, or any rule
 *                  failing Zod validation. The thrown Error includes the
 *                  rule index and the Zod issue path.
 */
export function loadRules(yamlPath: string): Rule[] {
  let content: string;
  try {
    content = readFileSync(yamlPath, 'utf8');
  } catch (err) {
    // ENOENT — the file simply doesn't exist. Many repos start without
    // a skills.yaml, so this is a normal early-exit, not a failure.
    if (isNodeErrnoException(err) && err.code === 'ENOENT') return [];
    throw err;
  }

  if (content.trim() === '') return [];

  // Parse YAML → unknown. We don't trust the shape; Zod is the source of
  // truth for what a rule is.
  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse YAML at ${yamlPath}: ${detail}`);
  }

  if (parsed === null || parsed === undefined) return [];

  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Invalid skills file at ${yamlPath}: expected top-level object with shape { rules: [...] }`,
    );
  }

  const top = parsed as Record<string, unknown>;
  if (!('rules' in top)) {
    throw new Error(
      `Invalid skills file at ${yamlPath}: missing top-level 'rules' key`,
    );
  }

  const rawRules = top.rules;
  if (rawRules === null || rawRules === undefined) return [];
  if (!Array.isArray(rawRules)) {
    throw new Error(
      `Invalid skills file at ${yamlPath}: 'rules' must be an array, got ${typeof rawRules}`,
    );
  }

  const out: Rule[] = [];
  for (let i = 0; i < rawRules.length; i++) {
    const raw = rawRules[i];
    const result = RuleSchema.safeParse(raw);
    if (!result.success) {
      throw new Error(
        `Invalid rule at index ${i} in ${yamlPath}: ${formatZodError(result.error, raw)}`,
      );
    }
    out.push(result.data);
  }
  return out;
}

/**
 * Render a ZodError as a single-line message with each issue's path
 * (so users can find the offending field) and message. Includes the
 * rule's `id` if present in the raw payload — that's typically more
 * useful than just an index when the file has many rules.
 */
function formatZodError(err: ZodError, raw: unknown): string {
  const ruleId = extractRuleId(raw);
  const idLabel = ruleId ? ` (rule id: '${ruleId}')` : '';
  const issues = err.issues
    .map((iss) => {
      const path = iss.path.length > 0 ? iss.path.join('.') : '<root>';
      return `${path}: ${iss.message}`;
    })
    .join('; ');
  return `${idLabel} ${issues}`.trim();
}

function extractRuleId(raw: unknown): string | undefined {
  if (raw && typeof raw === 'object' && 'id' in raw) {
    const id = (raw as { id: unknown }).id;
    if (typeof id === 'string') return id;
  }
  return undefined;
}

function isNodeErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}
