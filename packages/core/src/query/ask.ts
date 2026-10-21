import type { Database } from '../schema/database.js';
import type { NodeRow, EdgeRow } from '../schema/types.js';

const STOP_WORDS = new Set([
  'the','is','how','where','what','why','when','who','which',
  'are','was','were','be','been','being',
  'a','an','in','of','on','to','for','from','at','by','with','as','into',
  'do','does','did','done',
  'this','that','these','those',
  'it','its','he','she','they','them','we','us','you','your','our','my','me','i',
  'show','find','tell','give','get','look','search','about','around','here','there',
  'use','using','used','need','want','make','made',
  'and','or','but','not','no','yes','if','then',
  'work','works','working','worked',
  'have','has','had',
  'can','could','should','would','will','shall',
]);

export interface AskOptions {
  /** Max number of hits returned (default 10) */
  limit?: number;
  /** Whether to populate `related` with 1-hop edges and endpoint nodes (default true) */
  expand?: boolean;
}

export interface AskHit {
  node: NodeRow;
  score: number;
  matchedTerms: string[];
  related: { nodes: NodeRow[]; edges: EdgeRow[] };
}

export interface AskResult {
  query: string;
  terms: string[];
  hits: AskHit[];
  durationMs: number;
}

export function ask(db: Database, query: string, opts: AskOptions = {}): AskResult {
  const start = Date.now();
  const terms = tokenize(query);
  const limit = opts.limit ?? 10;
  const expand = opts.expand ?? true;

  if (terms.length === 0) {
    return { query, terms, hits: [], durationMs: Date.now() - start };
  }

  const scoreMap = new Map<string, { node: NodeRow; matchedTerms: Set<string> }>();
  for (const term of terms) {
    const matches = db.searchNodesByName(term);
    for (const node of matches) {
      const existing = scoreMap.get(node.qualified_name);
      if (existing) {
        existing.matchedTerms.add(term);
      } else {
        scoreMap.set(node.qualified_name, {
          node,
          matchedTerms: new Set([term]),
        });
      }
    }
  }

  // An exact qualified_name (`src/compose.ts::compose`) is unambiguous: return
  // only that node, so its edges aren't buried under keyword hits on the same
  // terms (test files, siblings with similar names).
  const exact = db.getNodeByQualified(query.trim());
  const ranked = exact
    ? [{ node: exact, score: terms.length + 1, matchedTerms: [...new Set(terms)].sort(), related: { nodes: [] as NodeRow[], edges: [] as EdgeRow[] } }]
    : Array.from(scoreMap.values())
        .map(({ node, matchedTerms }) => {
          const termScore = matchedTerms.size;
          const centralityBonus = Math.min(node.centrality_score, 100) * 0.01;
          return {
            node,
            score: termScore + centralityBonus,
            matchedTerms: Array.from(matchedTerms).sort(),
            related: { nodes: [] as NodeRow[], edges: [] as EdgeRow[] },
          };
        })
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return a.node.qualified_name.localeCompare(b.node.qualified_name);
        })
        .slice(0, limit);

  if (expand) {
    for (const hit of ranked) {
      const outgoing = db.queryEdges({ source_qualified: hit.node.qualified_name });
      const incoming = db.queryEdges({ target_qualified: hit.node.qualified_name });
      hit.related.edges = [...outgoing, ...incoming];

      const otherEnds = new Set<string>();
      for (const e of outgoing) otherEnds.add(e.target_qualified);
      for (const e of incoming) otherEnds.add(e.source_qualified);

      const relatedNodes: NodeRow[] = [];
      for (const qn of otherEnds) {
        const found = db.getNodeByQualified(qn);
        if (found) relatedNodes.push(found);
      }
      hit.related.nodes = relatedNodes;
    }
  }

  return {
    query,
    terms,
    hits: ranked,
    durationMs: Date.now() - start,
  };
}

function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}
