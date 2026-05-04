/**
 * Repos that ship versioned APIs (Cal.com is one) name classes with a
 * trailing tag like `_2024_04_15`, `_v2`, or `2024_09_04`. The convention
 * "all classes ending in Module end in Module" should still hold for
 * `BookingsModule_2024_08_13`. Strip the trailing tag before suffix
 * comparison so the underlying convention is visible to the miner and
 * the validator.
 *
 * We strip:
 *   - `_v?\d+(_\d+)*` at end (e.g. `_v2`, `_2024_04_15`, `_v1_2_3`)
 *   - `\d{4}_\d{2}_\d{2}$` at end (no leading underscore — e.g.
 *     `Slots2024_09_04`)
 *
 * If the strip would produce an empty string, leave the name alone —
 * those aren't real version tags.
 */

const TRAILING_VERSION_TAG = /(?:_v?\d+(?:_\d+)*|\d{4}_\d{2}_\d{2})$/;

export function stripVersionTag(name: string): string {
  const stripped = name.replace(TRAILING_VERSION_TAG, '');
  return stripped.length === 0 ? name : stripped;
}
