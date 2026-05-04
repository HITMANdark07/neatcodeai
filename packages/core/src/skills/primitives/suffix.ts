/**
 * Shared suffix-mining helper used by naming-pattern and folder-naming.
 *
 * The naive "longest common suffix above threshold" approach picks
 * fragments like "rvice.ts" out of a mix of `*Service.ts` and
 * `*.service.ts` because both end in those characters. Real
 * conventions land on a boundary: a separator (`.`, `-`, `_`, `/`, `:`),
 * a CamelCase break (lowercase → uppercase transition), or the start
 * of the string. Suffixes that begin mid-word are filtered out.
 */

const SEPARATORS = /[.\-_/:]/;
const UPPER = /[A-Z]/;

/**
 * Does the suffix of length `suffixLen` start at a natural boundary
 * inside `name`? True when:
 *   - the suffix IS the whole name (suffixLen >= name.length), or
 *   - the suffix's first character is a separator, or
 *   - the suffix's first character is an uppercase letter and the
 *     preceding char is a lowercase letter (CamelCase break), or
 *   - the character preceding the suffix is a separator.
 */
export function hasSuffixBoundary(name: string, suffixLen: number): boolean {
  if (suffixLen >= name.length) return true;
  const firstChar = name.charAt(name.length - suffixLen);
  const prevChar = name.charAt(name.length - suffixLen - 1);

  if (SEPARATORS.test(firstChar)) return true;
  if (SEPARATORS.test(prevChar)) return true;
  // CamelCase break: previous char lowercase, first suffix char uppercase.
  if (UPPER.test(firstChar) && !UPPER.test(prevChar)) return true;
  return false;
}

/**
 * Find the longest suffix of length >= minLen that:
 *   - lands on a natural boundary in every name that contributes to it,
 *   - and is shared by >= threshold of the input names.
 *
 * Names that don't have a natural boundary at the given length are
 * silently excluded from that length's count, so junk fragments never
 * win even at low thresholds.
 *
 * Tries lengths longest-first: the most specific suffix that meets
 * threshold is returned. Returns null if nothing qualifies.
 */
export function findStrongestSuffix(
  names: string[],
  threshold: number,
  minLen: number,
): { suffix: string; count: number } | null {
  if (names.length === 0) return null;
  const minNameLen = Math.min(...names.map((n) => n.length));
  for (let len = minNameLen; len >= minLen; len--) {
    const counts = new Map<string, number>();
    for (const name of names) {
      if (!hasSuffixBoundary(name, len)) continue;
      const sfx = name.slice(-len);
      counts.set(sfx, (counts.get(sfx) ?? 0) + 1);
    }
    let best: { suffix: string; count: number } | null = null;
    for (const [suffix, count] of counts) {
      if (count / names.length < threshold) continue;
      // Prefer separator-prefixed suffixes when count ties — ".service.ts"
      // beats "service.ts" so the rule reads as a real convention.
      if (
        !best ||
        count > best.count ||
        (count === best.count && prefersOver(suffix, best.suffix))
      ) {
        best = { suffix, count };
      }
    }
    if (best) return best;
  }
  return null;
}

const SEP_PREFIX = /^[.\-_/:]/;

function prefersOver(a: string, b: string): boolean {
  const aSep = SEP_PREFIX.test(a);
  const bSep = SEP_PREFIX.test(b);
  if (aSep && !bSep) return true;
  if (bSep && !aSep) return false;
  // Same separator class: prefer longer (more specific).
  return a.length > b.length;
}

/**
 * Find a small set (≤ maxSuffixes) of boundary-aligned suffixes whose
 * union covers >= threshold of the input names. Greedy set-cover, with
 * tie-breaking that prefers longer and separator-prefixed suffixes so
 * the output is human-readable. Returns null if no covering set fits.
 *
 * Use case: `__tests__/` containing both `.test.ts` and `.test.tsx`
 * files, where neither suffix alone clears the threshold.
 *
 * If a single suffix already clears threshold, the result is a one-element
 * array — callers should collapse to scalar at that point.
 */
export function findCoveringSuffixes(
  names: string[],
  threshold: number,
  minLen: number,
  maxSuffixes = 3,
): { suffixes: string[]; count: number } | null {
  if (names.length === 0) return null;

  // For each name, enumerate every valid boundary suffix ≥ minLen.
  const candidatesByName: Set<string>[] = names.map((n) => {
    const set = new Set<string>();
    for (let len = n.length; len >= minLen; len--) {
      if (hasSuffixBoundary(n, len)) set.add(n.slice(-len));
    }
    return set;
  });

  // Reject suffixes that equal at least one full filename — those are
  // individual files, not conventions. We keep them in the per-name set
  // for the boundary-detection loop above, then drop them globally here.
  const wholeNames = new Set(names);
  const freq = new Map<string, number>();
  for (const set of candidatesByName) {
    for (const s of set) {
      if (wholeNames.has(s)) continue;
      freq.set(s, (freq.get(s) ?? 0) + 1);
    }
  }

  const covered = new Set<number>();
  const chosen: string[] = [];
  const target = Math.ceil(threshold * names.length);

  while (chosen.length < maxSuffixes && covered.size < target) {
    let best: { suffix: string; gain: number; pref: number } | null = null;
    for (const suffix of freq.keys()) {
      if (chosen.includes(suffix)) continue;
      let gain = 0;
      for (let i = 0; i < names.length; i++) {
        if (covered.has(i)) continue;
        if (candidatesByName[i]!.has(suffix)) gain++;
      }
      if (gain === 0) continue;
      // Tie-break preference: separator-prefixed suffixes (like ".test.ts")
      // dominate, then longer-is-better. The separator weight intentionally
      // overpowers length so a 9-char ".test.tsx" beats a 10-char whole-name
      // "e.test.tsx" — the latter is just one filename, not a convention.
      const pref =
        (/[.\-_/:]/.test(suffix.charAt(0)) ? 1000 : 0) + suffix.length;
      if (
        !best ||
        gain > best.gain ||
        (gain === best.gain && pref > best.pref)
      ) {
        best = { suffix, gain, pref };
      }
    }
    if (!best) break;
    chosen.push(best.suffix);
    for (let i = 0; i < names.length; i++) {
      if (covered.has(i)) continue;
      if (candidatesByName[i]!.has(best.suffix)) covered.add(i);
    }
  }

  if (covered.size < target) return null;
  return { suffixes: chosen, count: covered.size };
}
