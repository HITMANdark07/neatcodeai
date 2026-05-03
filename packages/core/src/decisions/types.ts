/**
 * Decision log types. The validator silences violations whose (rule_id,
 * location_key) is covered by an active, unexpired exception. Other
 * decision kinds are audit-only.
 */

export type DecisionLocation =
  | { kind: 'node'; qualified_name: string }
  | { kind: 'file'; file_path: string };

export interface Exception {
  kind: 'exception';
  rule_id: string;
  location: DecisionLocation;
  recorded_at: string; // ISO 8601 UTC
  expires_at?: string; // ISO 8601 UTC; absent = no expiry
  reason?: string;
}

/** Audit-only record of a rule definition change. Engine ignores. */
export interface Supersession {
  kind: 'supersession';
  rule_id: string;
  recorded_at: string;
  note?: string;
}

/** Cancels the most recent matching exception (by rule_id + location key). */
export interface Revoke {
  kind: 'revoke';
  rule_id: string;
  location: DecisionLocation;
  recorded_at: string;
  reason?: string;
}

export type Decision = Exception | Supersession | Revoke;

/** Stable identifier for matching exceptions ↔ revokes ↔ violations. */
export function locationKey(loc: DecisionLocation): string {
  return loc.kind === 'node'
    ? `node::${loc.qualified_name}`
    : `file::${loc.file_path}`;
}

export function exceptionKey(rule_id: string, loc: DecisionLocation): string {
  return `${rule_id}|${locationKey(loc)}`;
}
