/**
 * File I/O for the skills curation pipeline. Pure transforms live in
 * `./promote.ts`; this file owns all disk reads, atomic writes, and the
 * minimal YAML extraction needed to keep the active and rejected files
 * idempotent across runs.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { RejectedEntry } from './types.js';
import { extractIds } from './promote.js';

export const ACTIVE_RULES_FILENAME = 'skills.yaml';
export const ACTIVE_RULES_LOCAL_FILENAME = 'skills.local.yaml';
export const CANDIDATES_FILENAME = 'skills.candidates.yaml';
export const REJECTED_FILENAME = 'skills.rejected.yaml';

export interface SkillsPaths {
  activeTeam: string;
  activeLocal: string;
  candidates: string;
  rejected: string;
}

/** Resolve the standard skills file paths under `<repoRoot>/.neetcode/`. */
export function skillsPaths(repoRoot: string): SkillsPaths {
  const dot = join(repoRoot, '.neetcode');
  return {
    activeTeam: join(dot, ACTIVE_RULES_FILENAME),
    activeLocal: join(dot, ACTIVE_RULES_LOCAL_FILENAME),
    candidates: join(dot, CANDIDATES_FILENAME),
    rejected: join(dot, REJECTED_FILENAME),
  };
}

/** Read a file or return null if it doesn't exist. */
export function readFileOrNull(path: string): string | null {
  if (!existsSync(path)) return null;
  return readFileSync(path, 'utf8');
}

/**
 * Write a file atomically: write to a sibling tmp path, then rename.
 * `rename(2)` is atomic within a single filesystem so partial writes
 * never expose a half-written rules file.
 */
export function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content);
  try {
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore — the rename failure is what we surface
    }
    throw e;
  }
}

/** Set of ids already promoted into a given active-rules file. */
export function readActiveRuleIds(path: string): Set<string> {
  const content = readFileOrNull(path);
  if (content === null) return new Set();
  return new Set(extractIds(content));
}

/** Parsed entries from the rejected file (id + timestamp + optional reason). */
export function readRejectedEntries(path: string): RejectedEntry[] {
  const content = readFileOrNull(path);
  if (content === null) return [];
  return parseRejectedYaml(content);
}

/** Quick id-only read of the rejected file — used as a derive() filter. */
export function readRejectedIds(path: string): Set<string> {
  return new Set(readRejectedEntries(path).map((e) => e.id));
}

/**
 * Append a rendered rule block to an active-rules file. Creates the file
 * with a header + `rules:` line if it doesn't exist. Caller is responsible
 * for verifying the id isn't already present (this function does not
 * de-dup; that's the CLI's job so it can print a helpful message).
 */
export function appendRuleBlock(
  path: string,
  ruleBlock: string,
  initialFileContent: () => string,
): void {
  ensureDir(path);
  const existing = readFileOrNull(path);
  if (existing === null) {
    // Fresh file — initialFileContent supplies header + opening `rules:` line.
    atomicWrite(path, ensureTrailingNewline(initialFileContent() + ruleBlock));
    return;
  }

  const normalized = collapseEmptyList(existing);
  const next = ensureTrailingNewline(normalized + ruleBlock);
  atomicWrite(path, next);
}

/**
 * Convert `rules: []` (the empty-state representation) into a `rules:` line
 * so we can append entries after it. No-op if the file already has entries.
 */
function collapseEmptyList(content: string): string {
  return content.replace(/^rules:\s*\[\]\s*$/m, 'rules:').trimEnd() + '\n';
}

function ensureTrailingNewline(s: string): string {
  return s.endsWith('\n') ? s : s + '\n';
}

function ensureDir(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
}

/**
 * Minimal YAML parser for our hand-rolled rejected file. We control the
 * emitter (renderRejectedYaml) so the format is constrained to:
 *
 *   rejected:
 *     - id: "..."
 *       rejected_at: "..."
 *       reason: "..."   # optional
 */
export function parseRejectedYaml(content: string): RejectedEntry[] {
  const out: RejectedEntry[] = [];
  const lines = content.split('\n');
  let inList = false;
  let cur: Partial<RejectedEntry> | null = null;

  const push = () => {
    if (cur && cur.id && cur.rejected_at) {
      const entry: RejectedEntry = {
        id: cur.id,
        rejected_at: cur.rejected_at,
      };
      if (cur.reason !== undefined) entry.reason = cur.reason;
      out.push(entry);
    }
    cur = null;
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (line.startsWith('#') || line.trim() === '') continue;
    if (line === 'rejected:' || line.startsWith('rejected:')) {
      inList = true;
      continue;
    }
    if (!inList) continue;

    const itemMatch = /^\s*-\s+id:\s+"((?:[^"\\]|\\.)*)"\s*$/.exec(line);
    if (itemMatch) {
      push();
      cur = { id: jsonUnquote(itemMatch[1]!) };
      continue;
    }
    const fieldMatch = /^\s+(\w+):\s+"((?:[^"\\]|\\.)*)"\s*$/.exec(line);
    if (fieldMatch && cur) {
      const key = fieldMatch[1]!;
      const val = jsonUnquote(fieldMatch[2]!);
      if (key === 'rejected_at') cur.rejected_at = val;
      else if (key === 'reason') cur.reason = val;
      else if (key === 'id') cur.id = val;
    }
  }
  push();
  return out;
}

function jsonUnquote(inner: string): string {
  try {
    return JSON.parse(`"${inner}"`) as string;
  } catch {
    return inner;
  }
}
