import { describe, expect, it } from 'vitest';
import { applyBudget, jsonByteLength } from './budget.js';

interface Hit {
  qualified_name: string;
  edges?: string[];
}

interface Response {
  hits: Hit[];
  truncated: boolean;
}

describe('applyBudget', () => {
  it('keeps response intact when under budget', () => {
    const r: Response = {
      hits: [{ qualified_name: 'a', edges: ['x'] }],
      truncated: false,
    };
    const out = applyBudget(r, { maxBytes: 1024 });
    expect(out.truncated).toBe(false);
    expect(out.hits[0]?.edges).toEqual(['x']);
  });

  it('drops edges first when over budget', () => {
    const fatEdges = Array.from({ length: 200 }, (_, i) => `edge_${i}`);
    const r: Response = {
      hits: [{ qualified_name: 'a', edges: fatEdges }],
      truncated: false,
    };
    const out = applyBudget(r, { maxBytes: 200 });
    expect(out.hits[0]?.edges).toBeUndefined();
    expect(out.truncated).toBe(true);
  });

  it('truncates hits if still over budget after dropping edges', () => {
    const r: Response = {
      hits: Array.from({ length: 50 }, (_, i) => ({
        qualified_name: `node_${i}_with_a_fairly_long_name_to_blow_budget`,
      })),
      truncated: false,
    };
    const out = applyBudget(r, { maxBytes: 200 });
    expect(out.truncated).toBe(true);
    expect(out.hits.length).toBeLessThan(50);
    expect(out.hits.length).toBeGreaterThanOrEqual(1);
  });

  it('jsonByteLength returns utf-8 byte count', () => {
    expect(jsonByteLength({ a: 1 })).toBe(7);
  });
});
