export interface BudgetOptions {
  maxBytes?: number;
}

export const DEFAULT_MAX_BYTES = 8 * 1024;

export function jsonByteLength(payload: unknown): number {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

/**
 * Apply a byte budget to a query-style response with `hits` and an `edges` slot per hit.
 * Strategy: if over budget, first drop edges; if still over, truncate hits and mark truncated.
 */
export interface Budgetable<H extends { edges?: unknown }> {
  hits: H[];
  truncated: boolean;
}

export function applyBudget<H extends { edges?: unknown }, R extends Budgetable<H>>(
  response: R,
  options: BudgetOptions = {},
): R {
  const max = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (jsonByteLength(response) <= max) return response;

  for (const hit of response.hits) {
    if (hit.edges !== undefined) hit.edges = undefined;
  }
  if (jsonByteLength(response) <= max) {
    response.truncated = true;
    return response;
  }

  while (response.hits.length > 1 && jsonByteLength(response) > max) {
    response.hits.pop();
  }
  response.truncated = true;
  return response;
}
