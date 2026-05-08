import {
  type Database,
  type LanguageAdapter,
  type NodeRow,
  adapterFor as defaultAdapterFor,
  getComposes,
  isDecoratorFactory,
  nodeLanguage,
  readEdgeDecoratorName,
} from '@neatcodeai/core';

export interface EffectiveDecorator {
  /** Decorator name, e.g. "UseGuards", "UseInterceptors". */
  decorator: string;
  /** Class symbol passed as the decorator argument, e.g. "PermissionsGuard". */
  target: string;
  /**
   * Where the decorator is declared — `class` means class-scope (inherited by
   * every method on that class); `method` means directly on the method itself.
   * Class-level decorators run first in NestJS execution order, so the array
   * is sorted class-first, then method-level.
   */
  source: 'class' | 'method';
  /**
   * When set, this entry was unfolded from a composite decorator factory
   * (e.g. `@Auth()` that wraps `applyDecorators(UseGuards(JwtGuard, AuthGuard))`).
   * The value is the chain of factory names traversed, joined by `>`.
   */
  via?: string;
}

const USE_DECORATORS = new Set([
  'UseGuards',
  'UseInterceptors',
  'UsePipes',
  'UseFilters',
]);
const COMPOSITE_RECURSION_CAP = 3;

/**
 * The full list of decorators that take effect for the given node.
 *
 * - For a class (or `nest_module`), this is its own class-level decorators
 *   plus any composite-decorator factories it uses, recursively unfolded.
 * - For a method, this is the parent class's class-level decorators followed
 *   by the method's own method-level decorators (i.e. the actual NestJS
 *   execution order). Composite factories on either are unfolded.
 * - For other node kinds, returns an empty array.
 *
 * This is the single field agents should consult to answer "what guards /
 * interceptors run on this endpoint" — combining method-level and
 * class-level scope manually is exactly the failure mode this prevents.
 *
 * v0.1.1 LOCK 3: this function reads decorator names through the
 * `LanguageAdapter` contract, not by parsing `node.extra` directly.
 * `adapter` is optional — when omitted, the registry default is used so
 * existing callers don't have to thread an adapter through. Foreign-language
 * nodes (Python, Go) yield `[]` because their adapter's `getAnnotations`
 * is a no-op for now and the composite-unfolding path is TS/NestJS-specific.
 */
export function effectiveDecorators(
  db: Database,
  node: NodeRow,
  adapter?: LanguageAdapter,
): EffectiveDecorator[] {
  // Decorator semantics here are TypeScript/NestJS-specific. Other
  // languages (Python's @decorator, Java annotations, etc.) work
  // differently and should be handled by their own paths when added.
  const lang = nodeLanguage(node);
  if (lang !== 'typescript' && lang !== 'javascript') return [];

  const eff = adapter ?? defaultAdapterFor(node);
  if (!eff) return [];

  if (node.kind === 'class' || node.kind === 'nest_module') {
    return [
      ...directlyApplied(db, node.qualified_name, 'class'),
      ...unfoldComposites(db, node, 'class', eff),
    ];
  }
  if (node.kind === 'method') {
    const fromClass: EffectiveDecorator[] = node.parent_qualified
      ? [
          ...directlyApplied(db, node.parent_qualified, 'class'),
          ...unfoldCompositesFor(db, node.parent_qualified, 'class', eff),
        ]
      : [];
    const fromMethod = [
      ...directlyApplied(db, node.qualified_name, 'method'),
      ...unfoldComposites(db, node, 'method', eff),
    ];
    return [...fromClass, ...fromMethod];
  }
  return [];
}

/**
 * `decorated-by` edges — these track decorators that take a class-symbol
 * argument written directly in the source (e.g. `@UseGuards(MyGuard)`).
 */
function directlyApplied(
  db: Database,
  qualified: string,
  source: 'class' | 'method',
): EffectiveDecorator[] {
  const edges = db.queryEdges({ source_qualified: qualified });
  const out: EffectiveDecorator[] = [];
  for (const e of edges) {
    if (e.kind !== 'decorated-by') continue;
    const decorator = readEdgeDecoratorName(e.extra);
    out.push({ decorator, target: e.target_qualified, source });
  }
  return out;
}

/**
 * Walk the node's annotations (via the adapter contract). For any name that
 * resolves to a composite-decorator factory function in the graph, expand
 * its `composes` metadata into EffectiveDecorator entries with a `via:`
 * chain so the agent can see "this came from `@Auth()`."
 */
function unfoldComposites(
  db: Database,
  node: NodeRow,
  source: 'class' | 'method',
  adapter: LanguageAdapter,
): EffectiveDecorator[] {
  const names = adapter.getAnnotations(node);
  const out: EffectiveDecorator[] = [];
  for (const name of names) {
    out.push(...expandFactoryByName(db, name, source, 0));
  }
  return out;
}

function unfoldCompositesFor(
  db: Database,
  qualified: string,
  source: 'class' | 'method',
  adapter: LanguageAdapter,
): EffectiveDecorator[] {
  const node = db.getNodeByQualified(qualified);
  if (!node) return [];
  return unfoldComposites(db, node, source, adapter);
}

function expandFactoryByName(
  db: Database,
  name: string,
  source: 'class' | 'method',
  depth: number,
): EffectiveDecorator[] {
  if (depth > COMPOSITE_RECURSION_CAP) return [];
  const factory = findFactory(db, name);
  if (!factory) return [];
  const composes = getComposes(factory);
  if (!composes) return [];
  const out: EffectiveDecorator[] = [];
  for (const c of composes) {
    if (USE_DECORATORS.has(c.kind)) {
      for (const arg of c.args) {
        out.push({ decorator: c.kind, target: arg, source, via: name });
      }
      continue;
    }
    // Maybe this composes entry is itself a composite decorator factory.
    const nested = expandFactoryByName(db, c.kind, source, depth + 1);
    for (const n of nested) {
      out.push({ ...n, via: n.via ? `${name}>${n.via}` : name });
    }
  }
  return out;
}

function findFactory(db: Database, name: string): NodeRow | null {
  const matches = db
    .searchNodesByName(name)
    .filter((n) => n.kind === 'function' && n.name === name)
    .filter((n) => isDecoratorFactory(n));
  return matches[0] ?? null;
}

/**
 * Re-export of the core helper. Kept here under the original name so the
 * callers in `format/node.ts` keep their import surface unchanged.
 *
 * Returns `null` when the node isn't a composite decorator factory or its
 * `composes` metadata is missing/malformed.
 */
export function readComposes(
  node: NodeRow,
): Array<{ kind: string; args: string[] }> | null {
  return getComposes(node);
}
