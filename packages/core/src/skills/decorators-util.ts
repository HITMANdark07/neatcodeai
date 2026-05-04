import type { NodeRow } from '../schema/types.js';

/**
 * Read the `extra.decorators` array off a node row's serialized extra column.
 * Tolerates malformed JSON and missing fields by returning an empty array.
 */
export function getDecorators(node: NodeRow): string[] {
  if (!node.extra) return [];
  try {
    const parsed = JSON.parse(node.extra) as { decorators?: unknown };
    if (Array.isArray(parsed.decorators)) {
      return parsed.decorators.filter((d): d is string => typeof d === 'string');
    }
  } catch {
    // tolerate malformed extra
  }
  return [];
}
