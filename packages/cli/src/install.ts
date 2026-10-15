import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

export interface InstallOptions {
  targetDir: string;
  mcpBinaryPath: string;
  /** Default true. When true, also merges a delimited block into CLAUDE.md
   *  and copies the bundled skills into .claude/skills/. */
  withInstructions?: boolean;
  /** Override the on-disk path to packages/cli/templates/skills/. Used by tests. */
  skillsTemplateDir?: string;
}

export interface ClaudeMdResult {
  path: string;
  /** 'created' | 'updated' (block already existed) | 'appended' (file existed, no block yet) | 'skipped' (--no-instructions) */
  action: 'created' | 'updated' | 'appended' | 'skipped';
}

export interface SkillsInstallResult {
  /** Absolute path to .claude/skills/ in the target repo. */
  dir: string;
  /** Skills copied for the first time. */
  created: string[];
  /** Skills overwritten because the on-disk version was a prior neatcode template. */
  updated: string[];
  /** Skills present but user-modified — left untouched. */
  preserved: string[];
  /** 'skipped' when --no-instructions, otherwise 'installed'. */
  action: 'installed' | 'skipped';
}

export interface SkillsUninstallResult {
  dir: string;
  /** Skill files deleted because their content matched a known template. */
  removed: string[];
  /** Skill files preserved because the user modified them. */
  preserved: string[];
  /** 'no-skills' when nothing was present to begin with. */
  action: 'removed' | 'partial' | 'no-skills';
}

export interface InstallResult {
  configPath: string;
  created: boolean;
  overwritten: boolean;
  mcpBinaryExists: boolean;
  claudeMd: ClaudeMdResult;
  skills: SkillsInstallResult;
}

export interface UninstallOptions {
  targetDir: string;
  skillsTemplateDir?: string;
}

export interface UninstallResult {
  mcp: { path: string; action: 'removed' | 'not-present' | 'no-config' };
  claudeMd: { path: string; action: 'removed' | 'not-present' | 'no-file' };
  skills: SkillsUninstallResult;
}

/**
 * Names of the skills bundled with neatcode. Each must have a directory
 * under packages/cli/templates/skills/<name>/SKILL.md.
 */
export const BUNDLED_SKILLS = [
  'brainstorming',
  'writing-plans',
  'tdd',
  'debugging',
  'verifying',
  'code-review',
  'capturing-conventions',
  'validating-diff',
  'exploring-codebase',
  'filing-knowledge',
] as const;

export type BundledSkill = (typeof BUNDLED_SKILLS)[number];

const BLOCK_START = '<!-- neatcode:start -->';
const BLOCK_END = '<!-- neatcode:end -->';

const INSTRUCTION_BODY = `## neatcode usage (auto-generated)

This repo uses [neatcode](https://github.com/HitmanDark07/neatcodeai) for codebase intelligence and convention enforcement. The MCP server is wired in via \`.mcp.json\`. Skills are installed under \`.claude/skills/\`.

**Operating Procedures** — invoke skills (project-level, in \`.claude/skills/\`) at the right moments:

Before any feature or non-trivial change:
1. \`brainstorming\` — design first, code second.
2. \`exploring-codebase\` — find existing patterns via \`query_graph\` instead of grepping.
3. \`writing-plans\` — save to \`.neatcode/plans/YYYY-MM-DD-<feature>.md\`.
4. \`tdd\` — failing test first.

Before claiming any change is complete:
5. \`validating-diff\` — call \`validate_diff\` and confirm clean.
6. \`code-review\` — structured review pass against rules + diff before merge.
7. \`verifying\` — tests pass AND \`validate_diff\` clean.

When the user expresses a rule (must / never / always / going forward / no longer / forbid / require):
8. \`capturing-conventions\` triggers automatically. Confirm before writing to \`.neatcode/skills.yaml\`.

On a fresh repo (no rules yet) when the user asks orientation questions ("what should I do?", "what conventions exist here?"):
9. Proactively call \`derive_candidates\` to mine the graph for candidate rules, walk the user through them, then bulk-persist via \`accept_derived_candidates\`. Trigger when \`get_repo_overview\` shows \`active_rules: 0\` AND the user is in an orientation state — NOT mid-feature-work.

When asked a structural question (who calls X, what extends Y, what guards run on Z):
10. \`exploring-codebase\` — answer from the graph, not file reads.
11. \`filing-knowledge\` — after non-trivial answers, propose filing to \`.neatcode/memory/\`.

**Tool reference:**
- \`get_repo_overview\` — call once at session start for orientation (file counts, frameworks, layout, active rules).
- \`query_graph\` — "what handles X?", "what calls Y?", "what depends on Z?".
- \`find_node\` — exact lookup by name or qualified name.
- \`trace_flow\` — multi-hop call traversal with decorator annotations per step.
- \`validate_diff\` — at logical-unit boundaries (NOT every file write), pass the planned content to catch convention violations.
- \`propose_rule_from_prompt\` — capture one rule from natural-language phrasing.
- \`accept_proposed_rule\` — persist a confirmed candidate (per-item, interactive).
- \`derive_candidates\` — mine the graph snapshot for candidate rules; you reason through it and produce candidates inline.
- \`accept_derived_candidates\` — bulk-persist multiple candidates after user confirmation.

Do NOT invoke the \`update-config\` skill for repo conventions — that's for \`~/.claude/settings.json\` only.

To remove this section + skills: \`neatcode claude uninstall\`.`;

function instructionBlock(): string {
  return `${BLOCK_START}\n${INSTRUCTION_BODY}\n${BLOCK_END}\n`;
}

interface McpServerEntry {
  command: string;
  args: string[];
}

/**
 * Read the bundled SKILL.md for a given skill name. Returns the verbatim
 * contents that should land in <targetDir>/.claude/skills/<name>/SKILL.md.
 *
 * Throws if the templates directory is missing — the caller is expected to
 * pass a valid `templatesDir` resolved from the CLI binary location.
 */
function readBundledSkill(templatesDir: string, name: BundledSkill): string {
  const path = join(templatesDir, name, 'SKILL.md');
  if (!existsSync(path)) {
    throw new Error(`Bundled skill template missing: ${path}`);
  }
  return readFileSync(path, 'utf8');
}

/** Build a set of all known SKILL.md contents that neatcode has shipped at any
 *  point. Used by uninstall to detect "we own this file" without keeping an
 *  upgrade catalog. v0.1.1 tracks only the current bundle.  */
function knownSkillContents(templatesDir: string): Set<string> {
  const out = new Set<string>();
  for (const name of BUNDLED_SKILLS) {
    const path = join(templatesDir, name, 'SKILL.md');
    if (existsSync(path)) out.add(readFileSync(path, 'utf8'));
  }
  return out;
}

/**
 * Install the bundled skills into <targetDir>/.claude/skills/<name>/SKILL.md.
 *
 *  - Skill directory missing → create with the bundled template.
 *  - File present, content equals current template → no-op (skill counted as `created` on first run, `updated` only on actual change).
 *  - File present, content equals a previously-bundled template (same content here in v0.1.1) → overwrite to match latest.
 *  - File present, content differs from any known template → user customized; preserve.
 *
 * Returns counts and lists for reporting.
 */
export function installSkills(
  targetDir: string,
  templatesDir: string,
): SkillsInstallResult {
  const dir = join(targetDir, '.claude', 'skills');
  const created: string[] = [];
  const updated: string[] = [];
  const preserved: string[] = [];

  for (const name of BUNDLED_SKILLS) {
    const skillDir = join(dir, name);
    const skillFile = join(skillDir, 'SKILL.md');
    const desired = readBundledSkill(templatesDir, name);

    if (!existsSync(skillFile)) {
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(skillFile, desired);
      created.push(name);
      continue;
    }

    const existing = readFileSync(skillFile, 'utf8');
    if (existing === desired) {
      // Content equals what we'd write — nothing to do. Counts as "preserved
      // from prior install" rather than created/updated.
      continue;
    }
    // Different from current template. Could be (a) prior version we shipped,
    // or (b) user customization. v0.1.1 only ships one version, so any drift
    // means the user touched it — preserve.
    preserved.push(name);
  }

  return { dir, created, updated, preserved, action: 'installed' };
}

/**
 * Remove bundled skills from <targetDir>/.claude/skills/. Files whose content
 * matches a known neatcode template are removed; user-modified files are
 * preserved. Empty skill directories are pruned. The parent .claude/skills/
 * is left in place if any third-party skills remain there.
 */
export function uninstallSkills(
  targetDir: string,
  templatesDir: string,
): SkillsUninstallResult {
  const dir = join(targetDir, '.claude', 'skills');
  if (!existsSync(dir)) {
    return { dir, removed: [], preserved: [], action: 'no-skills' };
  }

  const known = knownSkillContents(templatesDir);
  const removed: string[] = [];
  const preserved: string[] = [];

  for (const name of BUNDLED_SKILLS) {
    const skillDir = join(dir, name);
    const skillFile = join(skillDir, 'SKILL.md');
    if (!existsSync(skillFile)) continue;
    const existing = readFileSync(skillFile, 'utf8');
    if (known.has(existing)) {
      rmSync(skillFile, { force: true });
      removed.push(name);
      // Prune the skill dir only if it is now empty (user may have stashed
      // notes or assets next to SKILL.md).
      try {
        const remaining = readdirSync(skillDir);
        if (remaining.length === 0) rmSync(skillDir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    } else {
      preserved.push(name);
    }
  }

  if (removed.length === 0 && preserved.length === 0) {
    return { dir, removed, preserved, action: 'no-skills' };
  }
  return {
    dir,
    removed,
    preserved,
    action: preserved.length > 0 ? 'partial' : 'removed',
  };
}

/**
 * Resolve the absolute path to packages/cli/templates/skills/ relative to the
 * CLI binary at packages/cli/dist/index.js. Mirrors `resolveMcpBinaryPath`.
 */
export function resolveSkillsTemplateDir(cliEntryUrl: string): string {
  const cliPath = fileURLToPath(cliEntryUrl);
  const cliDistDir = dirname(cliPath);
  return resolve(cliDistDir, '..', 'templates', 'skills');
}

export function installClaude(opts: InstallOptions): InstallResult {
  const configPath = join(opts.targetDir, '.mcp.json');
  let existing: Record<string, unknown> = {};
  let created = true;

  if (existsSync(configPath)) {
    created = false;
    const raw = readFileSync(configPath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(
        `Failed to parse existing .mcp.json: ${(e as Error).message}`,
      );
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('.mcp.json is not a JSON object — refusing to overwrite');
    }
    existing = parsed as Record<string, unknown>;
  }

  const rawServers = existing.mcpServers;
  let servers: Record<string, McpServerEntry>;
  if (rawServers === undefined) {
    servers = {};
  } else if (
    typeof rawServers === 'object' &&
    rawServers !== null &&
    !Array.isArray(rawServers)
  ) {
    servers = rawServers as Record<string, McpServerEntry>;
  } else {
    throw new Error('.mcp.json `mcpServers` is not a JSON object');
  }

  const overwritten = Object.prototype.hasOwnProperty.call(servers, 'neatcode');

  const next: Record<string, unknown> = {
    ...existing,
    mcpServers: {
      ...servers,
      neatcode: {
        command: 'node',
        args: [opts.mcpBinaryPath],
      },
    },
  };

  writeFileSync(configPath, JSON.stringify(next, null, 2) + '\n');

  const withInstructions = opts.withInstructions ?? true;
  const claudeMd = withInstructions
    ? mergeClaudeMd(opts.targetDir)
    : { path: join(opts.targetDir, 'CLAUDE.md'), action: 'skipped' as const };

  let skills: SkillsInstallResult;
  if (withInstructions && opts.skillsTemplateDir) {
    skills = installSkills(opts.targetDir, opts.skillsTemplateDir);
  } else {
    skills = {
      dir: join(opts.targetDir, '.claude', 'skills'),
      created: [],
      updated: [],
      preserved: [],
      action: 'skipped',
    };
  }

  return {
    configPath,
    created,
    overwritten,
    mcpBinaryExists: existsSync(opts.mcpBinaryPath),
    claudeMd,
    skills,
  };
}

/**
 * Idempotently merge the neatcode usage block into CLAUDE.md.
 *
 *   - File missing → create it with just the delimited block.
 *   - File exists, no neatcode block → append the block (preserves existing content).
 *   - File exists, neatcode block already present → replace just the block.
 *
 * Content outside the delimiters is never modified.
 */
export function mergeClaudeMd(targetDir: string): ClaudeMdResult {
  const path = join(targetDir, 'CLAUDE.md');
  const block = instructionBlock();

  if (!existsSync(path)) {
    writeFileSync(path, block);
    return { path, action: 'created' };
  }

  const existing = readFileSync(path, 'utf8');
  const startIdx = existing.indexOf(BLOCK_START);
  const endIdx = existing.indexOf(BLOCK_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    // Replace existing block.
    const before = existing.slice(0, startIdx);
    // Preserve the trailing newline after BLOCK_END if present.
    const afterStart = endIdx + BLOCK_END.length;
    const after = existing.slice(afterStart).replace(/^\n/, '');
    writeFileSync(path, before + block + (after ? '\n' + after : ''));
    return { path, action: 'updated' };
  }

  // No block present — append (with a leading separator if file isn't empty).
  const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  writeFileSync(path, existing + sep + block);
  return { path, action: 'appended' };
}

export function uninstallClaude(opts: UninstallOptions): UninstallResult {
  const mcpPath = join(opts.targetDir, '.mcp.json');
  const claudeMdPath = join(opts.targetDir, 'CLAUDE.md');

  // Remove the `neatcode` entry from .mcp.json (preserving other servers).
  let mcp: UninstallResult['mcp'];
  if (!existsSync(mcpPath)) {
    mcp = { path: mcpPath, action: 'no-config' };
  } else {
    const raw = readFileSync(mcpPath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(
        `Failed to parse existing .mcp.json: ${(e as Error).message}`,
      );
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('.mcp.json is not a JSON object');
    }
    const cfg = parsed as Record<string, unknown>;
    const servers = cfg.mcpServers;
    if (
      typeof servers === 'object' &&
      servers !== null &&
      !Array.isArray(servers) &&
      Object.prototype.hasOwnProperty.call(servers, 'neatcode')
    ) {
      const next = { ...(servers as Record<string, unknown>) };
      delete next.neatcode;
      const wrote: Record<string, unknown> = { ...cfg, mcpServers: next };
      writeFileSync(mcpPath, JSON.stringify(wrote, null, 2) + '\n');
      mcp = { path: mcpPath, action: 'removed' };
    } else {
      mcp = { path: mcpPath, action: 'not-present' };
    }
  }

  // Remove the delimited block from CLAUDE.md (preserving rest).
  let claudeMd: UninstallResult['claudeMd'];
  if (!existsSync(claudeMdPath)) {
    claudeMd = { path: claudeMdPath, action: 'no-file' };
  } else {
    const existing = readFileSync(claudeMdPath, 'utf8');
    const startIdx = existing.indexOf(BLOCK_START);
    const endIdx = existing.indexOf(BLOCK_END);
    if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
      claudeMd = { path: claudeMdPath, action: 'not-present' };
    } else {
      const before = existing.slice(0, startIdx).replace(/\n+$/, '');
      const after = existing.slice(endIdx + BLOCK_END.length).replace(/^\n+/, '');
      const next = before && after ? `${before}\n\n${after}` : before || after;
      const trailing = next.length > 0 ? next.replace(/\n*$/, '\n') : '';
      writeFileSync(claudeMdPath, trailing);
      claudeMd = { path: claudeMdPath, action: 'removed' };
    }
  }

  // Optional skill cleanup. We default to a no-op when no template dir was
  // provided so callers without on-disk templates (e.g. unit tests) can still
  // exercise mcp + CLAUDE.md uninstall paths.
  const skills: SkillsUninstallResult = opts.skillsTemplateDir
    ? uninstallSkills(opts.targetDir, opts.skillsTemplateDir)
    : {
        dir: join(opts.targetDir, '.claude', 'skills'),
        removed: [],
        preserved: [],
        action: 'no-skills',
      };

  return { mcp, claudeMd, skills };
}

/**
 * Resolve the absolute path to the `neatcode-mcp` binary of the
 * @neatcodeai/mcp package, using Node module resolution from this CLI's
 * location. Works whether npm nests mcp under the CLI's node_modules (a fresh
 * `npm i -g @neatcodeai/cli`), hoists it next to the CLI, or links it as a
 * workspace package in the monorepo. If mcp can't be resolved, falls back to
 * the monorepo sibling path so the caller can report it as missing.
 */
export function resolveMcpBinaryPath(cliEntryUrl: string): string {
  const cliPath = fileURLToPath(cliEntryUrl);
  try {
    const pkgJsonPath = realpathSync(
      createRequire(cliPath).resolve('@neatcodeai/mcp/package.json'),
    );
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      bin?: string | Record<string, string>;
    };
    const bin =
      typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.['neatcode-mcp'];
    return resolve(dirname(pkgJsonPath), bin ?? 'dist/index.js');
  } catch {
    return resolve(dirname(cliPath), '..', '..', 'mcp', 'dist', 'index.js');
  }
}
