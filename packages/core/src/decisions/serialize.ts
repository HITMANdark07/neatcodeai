/**
 * Hand-rolled emitter + parser for `.neetcode/decisions.yaml`. Same
 * approach as skills/parse-rules.ts: we control the format and avoid
 * adding a YAML dependency.
 *
 * Grammar (indent 2/4):
 *   decisions:
 *     - kind: "exception" | "supersession" | "revoke"
 *       rule_id: "..."
 *       recorded_at: "..."
 *       expires_at: "..."          # exception only, optional
 *       reason: "..."              # exception/revoke, optional
 *       note: "..."                # supersession, optional
 *       location:                  # exception/revoke
 *         kind: "node" | "file"
 *         qualified_name: "..."    # if kind=node
 *         file_path: "..."         # if kind=file
 */

import type { Decision, DecisionLocation } from './types.js';

const HEADER = `Decision log for this repo. Append-only by convention; the CLI
never deletes entries. To cancel an exception, append a 'revoke' entry
matching the same rule_id + location.`;

export function renderDecisionsYaml(decisions: readonly Decision[]): string {
  const lines: string[] = [];
  for (const line of HEADER.split('\n')) lines.push(`# ${line}`);
  lines.push('');
  if (decisions.length === 0) {
    lines.push('decisions: []');
  } else {
    lines.push('decisions:');
    for (const d of decisions) lines.push(...renderDecision(d));
  }
  lines.push('');
  return lines.join('\n');
}

function renderDecision(d: Decision): string[] {
  const lines: string[] = [];
  lines.push(`  - kind: ${q(d.kind)}`);
  lines.push(`    rule_id: ${q(d.rule_id)}`);
  lines.push(`    recorded_at: ${q(d.recorded_at)}`);
  if (d.kind === 'exception') {
    if (d.expires_at !== undefined) lines.push(`    expires_at: ${q(d.expires_at)}`);
    if (d.reason !== undefined) lines.push(`    reason: ${q(d.reason)}`);
    pushLocation(lines, d.location);
  } else if (d.kind === 'revoke') {
    if (d.reason !== undefined) lines.push(`    reason: ${q(d.reason)}`);
    pushLocation(lines, d.location);
  } else {
    if (d.note !== undefined) lines.push(`    note: ${q(d.note)}`);
  }
  return lines;
}

function pushLocation(lines: string[], loc: DecisionLocation): void {
  lines.push(`    location:`);
  lines.push(`      kind: ${q(loc.kind)}`);
  if (loc.kind === 'node') {
    lines.push(`      qualified_name: ${q(loc.qualified_name)}`);
  } else {
    lines.push(`      file_path: ${q(loc.file_path)}`);
  }
}

export function parseDecisionsYaml(content: string): Decision[] {
  const out: Decision[] = [];
  const lines = content.split('\n');

  let inList = false;
  let currentRaw: Partial<Decision> & { _location?: Partial<DecisionLocation> } | null = null;
  let inLocation = false;

  const flush = () => {
    if (currentRaw) {
      const finalized = finalizeDecision(currentRaw);
      if (finalized) out.push(finalized);
    }
    currentRaw = null;
    inLocation = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    if (!inList) {
      if (trimmed === 'decisions:' || trimmed === 'decisions: []') {
        inList = true;
      }
      continue;
    }

    const itemMatch = /^\s\s-\s+kind:\s+(.+)$/.exec(raw);
    if (itemMatch) {
      flush();
      const kind = parseScalar(itemMatch[1]!);
      currentRaw = { kind: kind as Decision['kind'] };
      inLocation = false;
      continue;
    }

    if (!currentRaw) continue;

    const indent = raw.length - raw.trimStart().length;
    const fieldMatch = /^\s+(\w+):\s*(.*)$/.exec(raw);
    if (!fieldMatch) continue;
    const key = fieldMatch[1]!;
    const valueRaw = fieldMatch[2] ?? '';

    if (indent === 4) {
      inLocation = false;
      if (key === 'location') {
        inLocation = true;
        currentRaw._location = {};
        continue;
      }
      const v = parseScalar(valueRaw);
      if (v === null) continue;
      switch (key) {
        case 'kind':
          (currentRaw as { kind?: string }).kind = v as Decision['kind'];
          break;
        case 'rule_id':
          (currentRaw as { rule_id?: string }).rule_id = v;
          break;
        case 'recorded_at':
          (currentRaw as { recorded_at?: string }).recorded_at = v;
          break;
        case 'expires_at':
          (currentRaw as { expires_at?: string }).expires_at = v;
          break;
        case 'reason':
          (currentRaw as { reason?: string }).reason = v;
          break;
        case 'note':
          (currentRaw as { note?: string }).note = v;
          break;
      }
      continue;
    }

    if (indent === 6 && inLocation && currentRaw._location) {
      const v = parseScalar(valueRaw);
      if (v === null) continue;
      if (key === 'kind') {
        currentRaw._location.kind = v as DecisionLocation['kind'];
      } else if (key === 'qualified_name' || key === 'file_path') {
        (currentRaw._location as Record<string, unknown>)[key] = v;
      }
    }
  }

  flush();
  return out;
}

function finalizeDecision(
  raw: Partial<Decision> & { _location?: Partial<DecisionLocation> },
): Decision | null {
  const kind = raw.kind;
  const rule_id = raw.rule_id;
  const recorded_at = raw.recorded_at;
  if (!kind || !rule_id || !recorded_at) return null;

  if (kind === 'supersession') {
    return raw.note !== undefined
      ? { kind, rule_id, recorded_at, note: raw.note }
      : { kind, rule_id, recorded_at };
  }

  // exception or revoke — both need a location
  const loc = finalizeLocation(raw._location);
  if (!loc) return null;

  if (kind === 'exception') {
    const out: Decision = { kind, rule_id, recorded_at, location: loc };
    if (raw.expires_at !== undefined) out.expires_at = raw.expires_at;
    if (raw.reason !== undefined) out.reason = raw.reason;
    return out;
  }
  if (kind === 'revoke') {
    const out: Decision = { kind, rule_id, recorded_at, location: loc };
    if (raw.reason !== undefined) out.reason = raw.reason;
    return out;
  }
  return null;
}

function finalizeLocation(
  raw: Partial<DecisionLocation> | undefined,
): DecisionLocation | null {
  if (!raw || !raw.kind) return null;
  if (raw.kind === 'node') {
    const qn = (raw as { qualified_name?: string }).qualified_name;
    return qn ? { kind: 'node', qualified_name: qn } : null;
  }
  if (raw.kind === 'file') {
    const fp = (raw as { file_path?: string }).file_path;
    return fp ? { kind: 'file', file_path: fp } : null;
  }
  return null;
}

function parseScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!trimmed.startsWith('"')) return trimmed;
  try {
    return JSON.parse(trimmed) as string;
  } catch {
    return null;
  }
}

function q(s: string): string {
  return JSON.stringify(s);
}
