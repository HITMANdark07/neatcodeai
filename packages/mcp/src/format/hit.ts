import type { AskHit } from '@neatcodeai/core';
import type { EdgeKind, NodeKind, Confidence } from '@neatcodeai/core';
import type { EffectiveDecorator } from './decorators.js';

export interface FormattedEdge {
  kind: EdgeKind;
  direction: 'in' | 'out';
  counterpart: string;
}

export interface FormattedHit {
  qualified_name: string;
  kind: NodeKind;
  name: string;
  file: string;
  line: number | null;
  score: number;
  matched_terms: string[];
  confidence: Confidence;
  edges?: FormattedEdge[];
  effective_decorators?: EffectiveDecorator[];
}

export interface EdgeFilter {
  /** When set, restrict to edges of this single kind. */
  relation?: EdgeKind;
  /** Which direction(s) to keep. `both` is the default. */
  direction?: 'incoming' | 'outgoing' | 'both';
}

const EDGES_PER_KIND_CAP = 5;
const FILTERED_EDGES_PER_KIND_CAP = 25;

export function formatHit(
  hit: AskHit,
  includeEdges: boolean,
  effective?: EffectiveDecorator[],
  filter?: EdgeFilter,
): FormattedHit {
  const formatted: FormattedHit = {
    qualified_name: hit.node.qualified_name,
    kind: hit.node.kind,
    name: hit.node.name,
    file: hit.node.file_path,
    line: hit.node.line_start,
    score: hit.score,
    matched_terms: hit.matchedTerms,
    confidence: hit.node.confidence,
  };

  if (includeEdges) {
    formatted.edges = formatEdges(hit, filter);
  }
  if (effective && effective.length > 0) {
    formatted.effective_decorators = effective;
  }
  return formatted;
}

function formatEdges(hit: AskHit, filter?: EdgeFilter): FormattedEdge[] {
  const self = hit.node.qualified_name;
  const wantDir = filter?.direction ?? 'both';
  const wantRel = filter?.relation;
  // When the caller explicitly asked for a single relation/direction they
  // probably want a fuller view than the default 5-per-kind preview cap.
  const cap =
    wantRel || filter?.direction
      ? FILTERED_EDGES_PER_KIND_CAP
      : EDGES_PER_KIND_CAP;
  const groups = new Map<string, FormattedEdge[]>();
  for (const e of hit.related.edges) {
    const direction: 'in' | 'out' = e.source_qualified === self ? 'out' : 'in';
    if (wantDir === 'incoming' && direction !== 'in') continue;
    if (wantDir === 'outgoing' && direction !== 'out') continue;
    if (wantRel && e.kind !== wantRel) continue;
    const counterpart =
      direction === 'out' ? e.target_qualified : e.source_qualified;
    const key = `${direction}:${e.kind}`;
    const arr = groups.get(key) ?? [];
    if (arr.length < cap) {
      arr.push({ kind: e.kind, direction, counterpart });
      groups.set(key, arr);
    }
  }
  return Array.from(groups.values()).flat();
}
