import {
  type LanguageAdapter,
  type NodeRow,
  type NodeKind,
  type Confidence,
  adapterFor as defaultAdapterFor,
  isComposesPartial,
} from '@neatcodeai/core';
import type { EffectiveDecorator } from './decorators.js';
import { readComposes } from './decorators.js';

export interface FormattedNode {
  qualified_name: string;
  kind: NodeKind;
  name: string;
  file: string;
  line: number | null;
  parent_qualified: string | null;
  confidence: Confidence;
  /**
   * Flat list of decorator NAMES on this node (e.g. ["Controller", "ApiTags"]).
   * Surfaces what's directly on the class/method without diving into `extra`.
   */
  decorators?: string[];
  /**
   * Decorator argument values, one entry per decorator. E.g. on a method
   * tagged `@Get('/booking') @Throttle({ ttl: 60_000 })`, this surfaces
   * `[{name: "Get", args: ["'/booking'"]}, {name: "Throttle", args: ["{ ttl: 60_000 }"]}]`.
   * Each arg is capped at ~60 chars; if you need the full value, read source.
   * Composite-factory args are captured separately via `composes` (uncapped).
   */
  decorator_args?: Array<{ name: string; args: string[] }>;
  /**
   * The merged list of class-symbol-argument decorators
   * (@UseGuards/@UseInterceptors/@UsePipes/@UseFilters), with their target
   * class and source scope. For "what guards/interceptors run on this
   * endpoint" — answer with this. Plain decorators like @Controller or
   * @ApiTags don't appear here; see `decorators` for the raw name list.
   */
  effective_decorators?: EffectiveDecorator[];
  /** True when this node is a composite decorator factory like `Auth()`. */
  is_decorator_factory?: true;
  /**
   * For decorator factories, the inlined decorators they apply via
   * `applyDecorators(...)`. Each entry is `{ kind, args }` where kind is
   * `UseGuards` / `ApiTags` / etc. Use this to answer "what does @Auth do?"
   * without reading the source.
   */
  composes?: Array<{ kind: string; args: string[] }>;
  /**
   * True when at least one composed decorator was a conditional spread
   * (e.g. `...(role ? [Roles(role)] : [])`) that we couldn't statically
   * capture. The `composes` array is a lower bound — additional decorators
   * may apply at runtime depending on the factory's args.
   */
  composes_partial?: true;
}

/**
 * Render a single graph node as the JSON shape returned by `find_node` /
 * `query_graph`. Adapter is consulted via the `LanguageAdapter` contract
 * (v0.1.1 LOCK 3) — when omitted, the registry default is used. Caller
 * passes `effective` already computed so different tools can supply
 * different unfold scopes.
 */
export function formatNode(
  node: NodeRow,
  effective?: EffectiveDecorator[],
  adapter?: LanguageAdapter,
): FormattedNode {
  const out: FormattedNode = {
    qualified_name: node.qualified_name,
    kind: node.kind,
    name: node.name,
    file: node.file_path,
    line: node.line_start,
    parent_qualified: node.parent_qualified,
    confidence: node.confidence,
  };
  const eff = adapter ?? defaultAdapterFor(node);
  const names = eff ? eff.getAnnotations(node) : [];
  if (names.length > 0) out.decorators = names;
  if (effective && effective.length > 0) {
    out.effective_decorators = effective;
  }
  const composes = readComposes(node);
  if (composes && composes.length > 0) {
    out.is_decorator_factory = true;
    out.composes = composes;
  }
  if (isComposesPartial(node)) out.composes_partial = true;
  if (eff) {
    const args = eff.getAnnotationArgs(node);
    if (args.length > 0) out.decorator_args = args;
  }
  return out;
}
