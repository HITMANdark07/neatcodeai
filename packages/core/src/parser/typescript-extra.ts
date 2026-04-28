/**
 * Defensive readers for TypeScript-specific fields packed into `NodeRow.extra`.
 *
 * The format layer (mcp/src/format/) used to inline `JSON.parse(node.extra)`
 * everywhere; v0.1.1's language-neutrality lock (LOCK 3) bans that pattern
 * — language-specific fields belong here, called via the adapter. The
 * `LanguageAdapter` contract exposes `getAnnotations` / `getAnnotationArgs`
 * for cross-language fields; the helpers below are TypeScript/NestJS
 * extras (composite decorator factories, the `composes_partial` flag)
 * that don't generalise to Python or Go and so live on a TS-specific
 * surface, not on the core contract.
 */

import type { NodeRow } from '../schema/types.js';

export interface ComposedEntry {
  kind: string;
  args: string[];
}

/** True when the node represents a composite decorator factory (TS only). */
export function isDecoratorFactory(node: NodeRow): boolean {
  return readExtraBool(node, 'is_decorator_factory');
}

/**
 * Whether the factory's `applyDecorators(...)` call had a conditional
 * spread we couldn't statically capture (e.g. `...(role ? [Roles(role)] : [])`).
 * Agents reading `composes` should treat its entries as a lower bound when
 * this is true.
 */
export function isComposesPartial(node: NodeRow): boolean {
  return readExtraBool(node, 'composes_partial');
}

/**
 * The inlined decorators a composite-decorator factory applies. Returns
 * `null` if the node isn't a factory (per `is_decorator_factory`) or if
 * the `composes` field is absent / malformed.
 */
export function getComposes(node: NodeRow): ComposedEntry[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(node.extra);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { is_decorator_factory?: unknown; composes?: unknown };
  if (obj.is_decorator_factory !== true) return null;
  if (!Array.isArray(obj.composes)) return null;
  const out: ComposedEntry[] = [];
  for (const entry of obj.composes) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = (entry as { kind?: unknown }).kind;
    const args = (entry as { args?: unknown }).args;
    if (typeof kind !== 'string') continue;
    if (!Array.isArray(args)) continue;
    out.push({
      kind,
      args: args.filter((a): a is string => typeof a === 'string'),
    });
  }
  return out;
}

/**
 * Decorator metadata stored on `decorated-by` edges (the decorator name
 * argument captured at parse time). The format layer surfaces this on
 * EffectiveDecorator entries; reading it through here keeps JSON.parse
 * out of mcp/src/format/.
 */
export function readEdgeDecoratorName(extraJson: string): string {
  try {
    const raw = JSON.parse(extraJson) as { decorator?: unknown };
    if (typeof raw.decorator === 'string') return raw.decorator;
  } catch {
    // tolerate malformed extra
  }
  return '';
}

function readExtraBool(node: NodeRow, key: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(node.extra);
  } catch {
    return false;
  }
  if (!raw || typeof raw !== 'object') return false;
  return (raw as Record<string, unknown>)[key] === true;
}
