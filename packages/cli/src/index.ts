import { Command } from 'commander';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  Database,
  TypeScriptAdapter,
  indexRepo,
  ask,
  derive,
  deriveWithAgent,
  renderSkillsYaml,
  candidateToActiveRule,
  renderActiveRulesFileHeader,
  renderRuleBlock,
  renderRejectedYaml,
  skillsPaths,
  readActiveRuleIds,
  readFileOrNull,
  readRejectedEntries,
  readRejectedIds,
  appendRuleBlock,
  atomicWrite,
  parseActiveRulesYaml,
  validateRepo,
  validateDiff,
  toRelativePosix,
  activeExceptionKeys,
  activeExceptions,
  decisionsPath,
  readDecisions,
  renderDecisionsYaml,
  writeRepoOverview,
  type ActiveRule,
  type AskHit,
  type ChangedFile,
  type Decision,
  type DecisionLocation,
  type Exception,
  type RejectedEntry,
  type RuleScope,
  type SkillCandidate,
  type SkillConfidence,
  // The validate engine returns the legacy location-based shape exported as
  // EngineViolation in v0.1.1. Migrating cli to the new rule-engine
  // Violation shape (per spec §4) is the job of Tasks 9–10. Until then we
  // keep the old import via the alias so the CLI keeps compiling.
  type EngineViolation as Violation,
} from '@neatcodeai/core';
import {
  installClaude,
  resolveMcpBinaryPath,
  resolveSkillsTemplateDir,
  uninstallClaude,
} from './install.js';
import { CLI_VERSION } from './version.js';

const READMES: Record<string, string> = {
  plans: `# .neatcode/plans/

Implementation plans authored by the \`writing-plans\` skill. Committed.

Convention: \`YYYY-MM-DD-<feature-name>.md\`. Each plan should include an
"Affected Symbols" section with qualified names from \`find_node\`.
`,
  specs: `# .neatcode/specs/

Locked specs authored by the \`brainstorming\` skill. Committed.

Convention: \`<feature-name>.md\` (or versioned: \`v0.1.1.md\`). One spec
per feature. Specs are the agreed design before code is written.
`,
};

const DEFAULT_NEATCODEIGNORE = `# neatcode ignore file (gitignore syntax)
# Edit freely. Use !pattern to override a built-in default.

# build artefacts
dist/
build/
coverage/
.next/
.turbo/

# generated TypeScript
*.generated.ts
*.generated.tsx
`;

const program = new Command();

program
  .name('neatcode')
  .description('OSS repo intelligence engine for AI coding tools')
  .version(CLI_VERSION);

program
  .command('init')
  .description('Initialize neatcode in the current repo')
  .action(async () => {
    const repoRoot = resolve(process.cwd());
    const dotDir = join(repoRoot, '.neatcode');
    const ignoreFile = join(repoRoot, '.neatcodeignore');

    if (!existsSync(dotDir)) {
      mkdirSync(dotDir, { recursive: true });
      console.log(`✓ Created ${dotDir}`);
    } else {
      console.log(`• ${dotDir} already exists`);
    }

    // Scaffold plans/ and specs/ for the writing-plans + brainstorming
    // skills (committed alongside decisions/ and memory/).
    for (const sub of ['plans', 'specs']) {
      const subDir = join(dotDir, sub);
      if (!existsSync(subDir)) {
        mkdirSync(subDir, { recursive: true });
        const readmePath = join(subDir, 'README.md');
        if (!existsSync(readmePath)) {
          writeFileSync(readmePath, READMES[sub] ?? '');
        }
      }
    }

    if (!existsSync(ignoreFile)) {
      writeFileSync(ignoreFile, DEFAULT_NEATCODEIGNORE);
      console.log(`✓ Created .neatcodeignore`);
    }

    const dbPath = join(dotDir, 'graph.db');
    const db = new Database(dbPath);
    const adapter = new TypeScriptAdapter();

    console.log('Indexing repository...');
    const result = await indexRepo({ repoRoot, db, adapter });

    const seconds = (result.durationMs / 1000).toFixed(1);
    console.log(
      `✓ Indexed ${result.filesIndexed} files (${result.nodes} nodes, ${result.edges} edges) in ${seconds}s`,
    );
    if (result.filesFailed > 0) {
      console.log(`⚠ ${result.filesFailed} files failed to parse`);
    }

    // Auto-derive candidate rules so first-time users see the lint output
    // without having to discover `skills derive`.
    const rejectedIdsForInit = readRejectedIds(skillsPaths(repoRoot).rejected);
    const deriveResult = derive(db, { rejectedIds: rejectedIdsForInit });
    const candidatesPath = join(dotDir, 'skills.candidates.yaml');
    writeFileSync(candidatesPath, renderSkillsYaml(deriveResult));
    writeRepoOverview(db, repoRoot);
    db.close();
    const total = deriveResult.candidates.length;
    if (total > 0) {
      console.log(
        `✓ Found ${total} convention candidate${total === 1 ? '' : 's'} — review: ${candidatesPath}`,
      );
    } else {
      console.log(
        `• No convention candidates met the default threshold; tweak with \`neatcode skills derive --threshold 0.85\` if curious.`,
      );
    }
  });

program
  .command('sync')
  .description('Update the graph from the current repo state')
  .option('--force', 'Re-parse every file even if unchanged')
  .action(async (opts: { force?: boolean }) => {
    const repoRoot = resolve(process.cwd());
    const dotDir = join(repoRoot, '.neatcode');
    if (!existsSync(dotDir)) {
      console.error('No .neatcode/ directory found. Run `neatcode init` first.');
      process.exit(1);
    }

    const dbPath = join(dotDir, 'graph.db');
    const db = new Database(dbPath);
    const adapter = new TypeScriptAdapter();

    const result = await indexRepo({
      repoRoot,
      db,
      adapter,
      force: opts.force ?? false,
    });
    writeRepoOverview(db, repoRoot);
    db.close();

    const seconds = (result.durationMs / 1000).toFixed(1);
    console.log(
      `✓ Scanned ${result.filesScanned} (${result.filesIndexed} re-indexed, ${result.filesSkipped} unchanged, ${result.filesFailed} failed) in ${seconds}s`,
    );
  });

program
  .command('ask <query>')
  .description('Query the graph')
  .option('--limit <n>', 'Max number of results', '10')
  .option('--no-expand', 'Skip 1-hop expansion of matches')
  .option('--json', 'Print structured JSON instead of formatted text')
  .action(
    (query: string, opts: { limit: string; expand: boolean; json?: boolean }) => {
      const repoRoot = resolve(process.cwd());
      const dotDir = join(repoRoot, '.neatcode');
      if (!existsSync(dotDir)) {
        console.error('No .neatcode/ directory found. Run `neatcode init` first.');
        process.exit(1);
      }
      const dbPath = join(dotDir, 'graph.db');
      const db = new Database(dbPath);
      const result = ask(db, query, {
        limit: parseInt(opts.limit, 10),
        expand: opts.expand,
      });
      db.close();

      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
        return;
      }

      if (result.terms.length === 0) {
        console.log('Query had no searchable terms after stop-word removal.');
        return;
      }
      if (result.hits.length === 0) {
        console.log(
          `No matches for ${JSON.stringify(result.terms)} in ${result.durationMs}ms.`,
        );
        return;
      }
      console.log(
        `Found ${result.hits.length} match${result.hits.length === 1 ? '' : 'es'} for ${JSON.stringify(result.terms)} in ${result.durationMs}ms\n`,
      );
      for (const hit of result.hits) {
        printHit(hit);
        console.log('');
      }
    },
  );

program
  .command('validate [files...]')
  .description(
    'Check active rules against the graph (no args) or against given files as a planned diff',
  )
  .option('--json', 'Print structured JSON instead of formatted text')
  .action((files: string[], opts: { json?: boolean }) => {
    const repoRoot = resolve(process.cwd());
    requireNeatcodeDir(repoRoot);

    const rules = loadActiveRules(repoRoot);
    if (rules.length === 0) {
      console.log('• No active rules in skills.yaml or skills.local.yaml. Run `neatcode skills accept --all` first.');
      return;
    }

    const dbPath = join(repoRoot, '.neatcode', 'graph.db');
    const db = new Database(dbPath, { readonly: true });

    const silenced = activeExceptionKeys(readDecisions(decisionsPath(repoRoot)));

    if (files.length === 0) {
      const repoResult = validateRepo(db, rules, silenced);
      db.close();
      printValidationResult(
        {
          mode: 'repo',
          violations: repoResult.violations,
          baseline_count: repoResult.violations.length,
          post_diff_count: repoResult.violations.length,
          silenced_count: repoResult.silenced_count,
        },
        rules.length,
        opts.json ?? false,
      );
      if (repoResult.violations.length > 0) process.exit(1);
      return;
    }

    const adapter = new TypeScriptAdapter();
    const changed: ChangedFile[] = [];
    for (const f of files) {
      const abs = resolve(f);
      if (!existsSync(abs)) {
        console.error(`File not found: ${abs}`);
        db.close();
        process.exit(1);
      }
      const content = readFileSync(abs, 'utf8');
      const relPath = toRelativePosix(abs, repoRoot);
      changed.push({ path: relPath, content });
    }

    const result = validateDiff(db, rules, adapter, repoRoot, changed, silenced);
    db.close();
    printValidationResult({ mode: 'diff', ...result }, rules.length, opts.json ?? false);
    if (result.violations.length > 0) process.exit(1);
  });

const exception = program
  .command('exception')
  .description('Record, list, and revoke validator exceptions');

exception
  .command('add <rule_id> <location>')
  .description(
    'Silence a validator violation. <location> is a qualified_name (src/x.ts::Foo) or a file path.',
  )
  .option('--days <n>', 'Time-bounded exception that expires after N days')
  .option('--reason <text>', 'Optional one-line reason')
  .action((rule_id: string, location: string, opts: { days?: string; reason?: string }) => {
    const repoRoot = resolve(process.cwd());
    requireNeatcodeDir(repoRoot);
    const path = decisionsPath(repoRoot);
    const decisions = readDecisions(path);
    const loc: DecisionLocation = parseLocationArg(location);

    const recorded_at = new Date().toISOString();
    const entry: Exception = { kind: 'exception', rule_id, location: loc, recorded_at };
    if (opts.days) {
      const days = parseInt(opts.days, 10);
      if (!Number.isFinite(days) || days <= 0) {
        console.error(`Invalid --days ${JSON.stringify(opts.days)}; must be a positive integer.`);
        process.exit(1);
      }
      const expiry = new Date(Date.now() + days * 86400 * 1000);
      entry.expires_at = expiry.toISOString();
    }
    if (opts.reason) entry.reason = opts.reason;

    const next: Decision[] = [...decisions, entry];
    atomicWrite(path, renderDecisionsYaml(next));
    const expiryText = entry.expires_at ? ` (expires ${entry.expires_at})` : '';
    console.log(`✓ Recorded exception for ${rule_id} at ${location}${expiryText}.`);
  });

exception
  .command('list')
  .description('List currently-active exceptions (unexpired and not revoked)')
  .action(() => {
    const repoRoot = resolve(process.cwd());
    requireNeatcodeDir(repoRoot);
    const decisions = readDecisions(decisionsPath(repoRoot));
    const active = activeExceptions(decisions);
    if (active.length === 0) {
      console.log('• No active exceptions.');
      return;
    }
    console.log(`${active.length} active exception${active.length === 1 ? '' : 's'}:`);
    for (const e of active) {
      const loc =
        e.location.kind === 'node' ? e.location.qualified_name : e.location.file_path;
      const expiry = e.expires_at ? ` · expires ${e.expires_at}` : '';
      const reason = e.reason ? ` · ${e.reason}` : '';
      console.log(`  ${e.rule_id} @ ${loc}${expiry}${reason}`);
    }
  });

exception
  .command('revoke <rule_id> <location>')
  .description('Append a revoke entry that cancels a prior exception')
  .option('--reason <text>', 'Optional reason for revocation')
  .action((rule_id: string, location: string, opts: { reason?: string }) => {
    const repoRoot = resolve(process.cwd());
    requireNeatcodeDir(repoRoot);
    const path = decisionsPath(repoRoot);
    const decisions = readDecisions(path);
    const loc: DecisionLocation = parseLocationArg(location);
    const entry: Decision = {
      kind: 'revoke',
      rule_id,
      location: loc,
      recorded_at: new Date().toISOString(),
      ...(opts.reason ? { reason: opts.reason } : {}),
    };
    const next = [...decisions, entry];
    atomicWrite(path, renderDecisionsYaml(next));
    console.log(`✓ Revoked exception for ${rule_id} at ${location}.`);
  });

const skills = program
  .command('skills')
  .description('Derive and manage repo conventions');

skills
  .command('derive')
  .description(
    'Mine the graph for high-coverage patterns; write candidates to .neatcode/skills.candidates.yaml',
  )
  .option('--threshold <n>', 'Coverage threshold in [0,1] (default 0.95)', '0.95')
  .option('--min-population <n>', 'Min nodes per group (default 5)', '5')
  .option(
    '--max-candidates <n>',
    'Max candidates emitted (default 50)',
    '50',
  )
  .option(
    '--with-agent',
    'Also use an LLM to propose candidate rules across all 6 primitives. Requires ANTHROPIC_API_KEY.',
  )
  .action(
    async (opts: {
      threshold: string;
      minPopulation: string;
      maxCandidates: string;
      withAgent?: boolean;
    }) => {
      const repoRoot = resolve(process.cwd());
      const dotDir = join(repoRoot, '.neatcode');
      if (!existsSync(dotDir)) {
        console.error('No .neatcode/ directory found. Run `neatcode init` first.');
        process.exit(1);
      }
      const dbPath = join(dotDir, 'graph.db');
      const paths = skillsPaths(repoRoot);
      const rejectedIds = readRejectedIds(paths.rejected);
      const db = new Database(dbPath, { readonly: true });
      const result = derive(db, {
        threshold: parseFloat(opts.threshold),
        minPopulation: parseInt(opts.minPopulation, 10),
        maxCandidates: parseInt(opts.maxCandidates, 10),
        rejectedIds,
      });

      let agentSummary: string | null = null;
      if (opts.withAgent) {
        if (!process.env['ANTHROPIC_API_KEY']) {
          console.error('--with-agent requires ANTHROPIC_API_KEY in env. Skipping agent miner.');
        } else {
          console.log('• Running agent miner…');
          const agent = await deriveWithAgent(db, {});
          if (agent.source === 'error') {
            agentSummary = `agent miner: error (no candidates added)`;
          } else {
            const existingIds = new Set(result.candidates.map((c) => c.id));
            const rejected = rejectedIds;
            let added = 0;
            for (const c of agent.candidates) {
              if (existingIds.has(c.id)) continue;
              if (rejected.has(c.id)) continue;
              result.candidates.push(c);
              result.countsByPrimitive[c.primitive] =
                (result.countsByPrimitive[c.primitive] ?? 0) + 1;
              added++;
            }
            agentSummary = `agent miner: ${added} new (${agent.candidates.length} returned, ${agent.candidates.length - added} dedup/rejected) in ${Math.round(agent.latency_ms)}ms`;
          }
        }
      }

      db.close();

      const yaml = renderSkillsYaml(result);
      const outPath = join(dotDir, 'skills.candidates.yaml');
      writeFileSync(outPath, yaml);

      const total = result.candidates.length;
      console.log(
        `✓ ${total} candidate${total === 1 ? '' : 's'} written to ${outPath}`,
      );
      const cd = result.countsByPrimitive['decorator-required'];
      const af = result.countsByPrimitive['annotation-forbidden'] ?? 0;
      const ifb = result.countsByPrimitive['import-forbidden'] ?? 0;
      const ef = result.countsByPrimitive['edge-forbidden'] ?? 0;
      const np = result.countsByPrimitive['naming-pattern'];
      const fn = result.countsByPrimitive['folder-naming-convention'];
      console.log(
        `  decorator-required: ${cd} · annotation-forbidden: ${af} · import-forbidden: ${ifb} · edge-forbidden: ${ef} · naming-pattern: ${np} · folder-naming: ${fn}`,
      );
      if (agentSummary) console.log(`  ${agentSummary}`);
      if (total === 0) {
        console.log(
          '  (no patterns met the threshold — try lowering with --threshold 0.9)',
        );
      } else {
        console.log(
          '  Review the file and copy keepers into .neatcode/skills.yaml.',
        );
      }
    },
  );

skills
  .command('accept [id]')
  .description(
    'Promote one or more candidates from skills.candidates.yaml into skills.yaml',
  )
  .option('--all', 'Promote every candidate that passes the filter')
  .option(
    '--confidence <level>',
    'With --all, restrict to high-only or high+medium (default: all)',
  )
  .option('--local', 'Write to skills.local.yaml (gitignored) instead of skills.yaml')
  .option('--scope <scope>', 'Rule scope: new (grandfather existing) or all', 'new')
  .action((id: string | undefined, opts: AcceptOptions) => {
    const repoRoot = resolve(process.cwd());
    requireNeatcodeDir(repoRoot);
    const paths = skillsPaths(repoRoot);

    const scope = parseScope(opts.scope);
    if (!scope) process.exit(1); // parseScope already printed the error
    const target = opts.local ? paths.activeLocal : paths.activeTeam;

    // Re-run the miner with permissive options so any previously surfaced
    // candidate id can be found regardless of the threshold the user used
    // when they reviewed the candidates file.
    const allCandidates = mineAllCandidates(repoRoot, paths.rejected);

    let toPromote: SkillCandidate[];
    if (opts.all) {
      const conf = parseConfidenceFilter(opts.confidence);
      if (conf === 'invalid') process.exit(1);
      toPromote = filterByConfidence(allCandidates, conf);
      const skipped = allCandidates.length - toPromote.length;
      if (skipped > 0) {
        console.log(
          `• Skipped ${skipped} candidate${skipped === 1 ? '' : 's'} below confidence filter`,
        );
      }
    } else {
      if (!id) {
        console.error('Provide an <id>, or pass --all. Run `neatcode skills derive` first to see ids.');
        process.exit(1);
      }
      const match = allCandidates.find((c) => c.id === id);
      if (!match) {
        console.error(`No candidate with id ${JSON.stringify(id)}. Run \`neatcode skills derive\` to refresh.`);
        process.exit(1);
      }
      toPromote = [match];
    }

    if (toPromote.length === 0) {
      console.log('• Nothing to promote.');
      return;
    }

    const existingIds = readActiveRuleIds(target);
    let promoted = 0;
    let alreadyPresent = 0;
    const promotedRules: ActiveRule[] = [];
    const zeroEvidenceRules: ActiveRule[] = [];
    for (const c of toPromote) {
      if (existingIds.has(c.id)) {
        alreadyPresent++;
        continue;
      }
      const rule = candidateToActiveRule(c, scope);
      appendRuleBlock(target, renderRuleBlock(rule), renderActiveRulesFileHeader);
      existingIds.add(c.id);
      promoted++;
      promotedRules.push(rule);
      // A rule from propose_rule_from_prompt has no graph evidence yet
      // (observed_in: 0). Flag those for an immediate baseline check so
      // the user knows whether accepting it would surface latent violations.
      if (c.evidence.observed_in === 0) {
        zeroEvidenceRules.push(rule);
      }
    }

    const targetLabel = opts.local
      ? '.neatcode/skills.local.yaml'
      : '.neatcode/skills.yaml';
    if (promoted === 0 && alreadyPresent > 0) {
      console.log(`• All ${alreadyPresent} candidate${alreadyPresent === 1 ? ' was' : 's were'} already in ${targetLabel} — no changes.`);
      return;
    }
    console.log(
      `✓ Promoted ${promoted} rule${promoted === 1 ? '' : 's'} to ${targetLabel} (${existingIds.size} total).`,
    );
    if (alreadyPresent > 0) {
      console.log(`  ${alreadyPresent} were already present and skipped.`);
    }

    // Baseline check for zero-evidence rules — agent-proposed rules without
    // mining backing. Runs validateRepo against just the new rules so the
    // user sees latent impact before merging.
    if (zeroEvidenceRules.length > 0) {
      const dbPath = join(repoRoot, '.neatcode', 'graph.db');
      const checkDb = new Database(dbPath, { readonly: true });
      try {
        const baseline = validateRepo(checkDb, zeroEvidenceRules);
        const byRule = new Map<string, number>();
        for (const v of baseline.violations) {
          byRule.set(v.rule_id, (byRule.get(v.rule_id) ?? 0) + 1);
        }
        for (const rule of zeroEvidenceRules) {
          const count = byRule.get(rule.id) ?? 0;
          if (count === 0) continue;
          const noun = count === 1 ? 'node' : 'nodes';
          console.log(
            `⚠  ${rule.id} would flag ${count} existing ${noun}. ` +
              (rule.scope === 'new'
                ? `Currently scope:"new" — existing offenders are grandfathered. Set scope:"all" in skills.yaml to enforce immediately.`
                : `scope:"all" — these will fire on the next \`neatcode validate\` run.`),
          );
        }
      } finally {
        checkDb.close();
      }
    }
  });

skills
  .command('reject <id>')
  .description(
    'Mark a candidate as rejected so future `derive` runs skip it',
  )
  .option('--reason <text>', 'Optional one-line reason recorded for future-you')
  .action((id: string, opts: { reason?: string }) => {
    const repoRoot = resolve(process.cwd());
    requireNeatcodeDir(repoRoot);
    const paths = skillsPaths(repoRoot);

    const existing = readRejectedEntries(paths.rejected);
    const now = new Date().toISOString();
    const without = existing.filter((e) => e.id !== id);
    const entry: RejectedEntry = opts.reason
      ? { id, rejected_at: now, reason: opts.reason }
      : { id, rejected_at: now };
    const next = [...without, entry];
    atomicWrite(paths.rejected, renderRejectedYaml(next));

    const wasPresent = existing.some((e) => e.id === id);
    if (wasPresent) {
      console.log(`✓ Refreshed rejection of ${JSON.stringify(id)} (${next.length} total rejected).`);
    } else {
      console.log(`✓ Rejected ${JSON.stringify(id)} (${next.length} total rejected).`);
    }
    console.log(`  Re-run \`neatcode skills derive\` to regenerate candidates without it.`);
  });

const claude = program
  .command('claude')
  .description('Claude Code integrations');

claude
  .command('install')
  .description('Write/merge .mcp.json + CLAUDE.md so Claude Code prefers neatcode for codebase rules')
  .option(
    '--no-instructions',
    'Skip the CLAUDE.md merge — only write .mcp.json',
  )
  .action((opts: { instructions: boolean }) => {
    const targetDir = resolve(process.cwd());
    const mcpBinaryPath = resolveMcpBinaryPath(import.meta.url);
    const skillsTemplateDir = resolveSkillsTemplateDir(import.meta.url);
    const result = installClaude({
      targetDir,
      mcpBinaryPath,
      withInstructions: opts.instructions,
      skillsTemplateDir,
    });

    if (result.created) {
      console.log(`✓ Created ${result.configPath}`);
    } else if (result.overwritten) {
      console.log(`✓ Updated neatcode entry in ${result.configPath}`);
    } else {
      console.log(`✓ Added neatcode entry to ${result.configPath}`);
    }

    switch (result.claudeMd.action) {
      case 'created':
        console.log(`✓ Created ${result.claudeMd.path} with neatcode usage block`);
        break;
      case 'appended':
        console.log(`✓ Added neatcode usage block to ${result.claudeMd.path}`);
        break;
      case 'updated':
        console.log(`✓ Refreshed neatcode usage block in ${result.claudeMd.path}`);
        break;
      case 'skipped':
        // --no-instructions
        break;
    }

    if (result.skills.action !== 'skipped') {
      const c = result.skills.created.length;
      const p = result.skills.preserved.length;
      const parts: string[] = [];
      if (c > 0) parts.push(`${c} new`);
      if (p > 0) parts.push(`${p} user-customized preserved`);
      const summary = parts.length > 0 ? parts.join(', ') : 'all up to date';
      console.log(`✓ Skills installed at ${result.skills.dir} (${summary})`);
    }

    if (!result.mcpBinaryExists) {
      console.log(
        `⚠ MCP binary not found at ${mcpBinaryPath} — run \`pnpm build\` (or rebuild @neatcodeai/mcp) before launching Claude Code.`,
      );
    }

    if (!existsSync(join(targetDir, '.neatcode'))) {
      console.log(
        `Next: run \`neatcode init\` to index this repo, then restart Claude Code.`,
      );
    } else {
      console.log(`Next: restart Claude Code (or reload the window).`);
    }
    if (result.claudeMd.action !== 'skipped') {
      console.log(`To remove later: \`neatcode claude uninstall\``);
    }
  });

claude
  .command('uninstall')
  .description('Remove neatcode from .mcp.json and the delimited block from CLAUDE.md')
  .action(() => {
    const targetDir = resolve(process.cwd());
    const skillsTemplateDir = resolveSkillsTemplateDir(import.meta.url);
    const result = uninstallClaude({ targetDir, skillsTemplateDir });

    switch (result.mcp.action) {
      case 'removed':
        console.log(`✓ Removed neatcode entry from ${result.mcp.path}`);
        break;
      case 'not-present':
        console.log(`• No neatcode entry in ${result.mcp.path} — nothing to remove`);
        break;
      case 'no-config':
        console.log(`• No .mcp.json found — nothing to remove`);
        break;
    }
    switch (result.claudeMd.action) {
      case 'removed':
        console.log(`✓ Removed neatcode block from ${result.claudeMd.path}`);
        break;
      case 'not-present':
        console.log(`• No neatcode block in ${result.claudeMd.path} — nothing to remove`);
        break;
      case 'no-file':
        console.log(`• No CLAUDE.md found — nothing to remove`);
        break;
    }
    if (result.skills.removed.length > 0) {
      console.log(
        `✓ Removed ${result.skills.removed.length} skill${result.skills.removed.length === 1 ? '' : 's'} from ${result.skills.dir}`,
      );
    }
    if (result.skills.preserved.length > 0) {
      console.log(
        `• Preserved ${result.skills.preserved.length} user-customized skill${result.skills.preserved.length === 1 ? '' : 's'} (delete manually if intended)`,
      );
    }
    console.log(`Restart Claude Code to drop the MCP server.`);
  });

program.parse();

function printHit(hit: AskHit): void {
  const { node, related } = hit;
  const decorators = parseDecorators(node.extra);
  const decoText = decorators.length > 0 ? ` • ${decorators.map((d) => '@' + d).join(' ')}` : '';
  const lineText =
    node.line_start !== null && node.line_end !== null
      ? `${node.line_start}–${node.line_end}`
      : '';
  console.log(`▸ ${node.qualified_name}  (${node.kind})`);
  console.log(`  L${lineText}${decoText}`);

  const outgoing = related.edges.filter(
    (e) => e.source_qualified === node.qualified_name,
  );
  const incoming = related.edges.filter(
    (e) => e.target_qualified === node.qualified_name,
  );
  printEdgeGroup('→', groupBy(outgoing, (e) => e.kind, (e) => stripPath(e.target_qualified)));
  printEdgeGroup('←', groupBy(incoming, (e) => e.kind, (e) => stripPath(e.source_qualified)));
}

function printEdgeGroup(
  arrow: string,
  groups: Map<string, string[]>,
): void {
  for (const [kind, items] of groups) {
    console.log(`  ${arrow} ${kind}: ${truncList(items, 5)}`);
  }
}

function groupBy<T>(
  items: T[],
  keyFn: (item: T) => string,
  valueFn: (item: T) => string,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const item of items) {
    const k = keyFn(item);
    const v = valueFn(item);
    const arr = out.get(k);
    if (arr) arr.push(v);
    else out.set(k, [v]);
  }
  return out;
}

function parseDecorators(extraJson: string): string[] {
  try {
    const e = JSON.parse(extraJson) as { decorators?: unknown };
    return Array.isArray(e.decorators) ? (e.decorators as string[]) : [];
  } catch {
    return [];
  }
}

function stripPath(qn: string): string {
  const idx = qn.indexOf('::');
  return idx === -1 ? qn : qn.slice(idx + 2);
}

function truncList(items: string[], max: number): string {
  const unique = Array.from(new Set(items));
  if (unique.length <= max) return unique.join(', ');
  return `${unique.slice(0, max).join(', ')} (+${unique.length - max} more)`;
}

interface AcceptOptions {
  all?: boolean;
  confidence?: string;
  local?: boolean;
  scope: string;
}

type ConfidenceFilter = 'all' | 'high' | 'medium' | 'invalid';

function requireNeatcodeDir(repoRoot: string): void {
  const dotDir = join(repoRoot, '.neatcode');
  if (!existsSync(dotDir)) {
    console.error('No .neatcode/ directory found. Run `neatcode init` first.');
    process.exit(1);
  }
}

function parseScope(input: string): RuleScope | null {
  if (input === 'new' || input === 'all') return input;
  console.error(`Invalid --scope ${JSON.stringify(input)}. Use "new" or "all".`);
  return null;
}

function parseConfidenceFilter(
  input: string | undefined,
): ConfidenceFilter {
  if (input === undefined) return 'all';
  if (input === 'high' || input === 'medium') return input;
  console.error(
    `Invalid --confidence ${JSON.stringify(input)}. Use "high" or "medium".`,
  );
  return 'invalid';
}

function filterByConfidence(
  candidates: SkillCandidate[],
  filter: Exclude<ConfidenceFilter, 'invalid'>,
): SkillCandidate[] {
  if (filter === 'all') return candidates;
  const allowed: SkillConfidence[] =
    filter === 'high' ? ['high'] : ['high', 'medium'];
  return candidates.filter((c) => allowed.includes(c.confidence));
}

function parseLocationArg(arg: string): DecisionLocation {
  // Heuristic: a qualified_name contains "::"; everything else is a file path.
  if (arg.includes('::')) {
    return { kind: 'node', qualified_name: arg };
  }
  return { kind: 'file', file_path: arg };
}

function loadActiveRules(repoRoot: string): ActiveRule[] {
  const paths = skillsPaths(repoRoot);
  const all: ActiveRule[] = [];
  for (const p of [paths.activeTeam, paths.activeLocal]) {
    const content = readFileOrNull(p);
    if (!content) continue;
    const parsed = parseActiveRulesYaml(content);
    if (parsed.issues.length > 0) {
      const rel = relative(repoRoot, p);
      for (const issue of parsed.issues) {
        console.error(`⚠ ${rel}: ${issue.message}`);
      }
    }
    all.push(...parsed.rules);
  }
  return all;
}

interface ValidationDisplay {
  mode: 'repo' | 'diff';
  violations: Violation[];
  baseline_count: number;
  post_diff_count: number;
  silenced_count: number;
}

function printValidationResult(
  result: ValidationDisplay,
  ruleCount: number,
  json: boolean,
): void {
  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  const silencedText =
    result.silenced_count > 0
      ? ` (${result.silenced_count} silenced by exception${result.silenced_count === 1 ? '' : 's'})`
      : '';
  if (result.violations.length === 0) {
    if (result.mode === 'repo') {
      console.log(
        `✓ No violations across ${ruleCount} rule${ruleCount === 1 ? '' : 's'}${silencedText}.`,
      );
    } else {
      const grand = result.baseline_count;
      const grandText =
        grand > 0 ? ` (${grand} pre-existing violation${grand === 1 ? '' : 's'} grandfathered)` : '';
      console.log(`✓ No new violations${grandText}${silencedText}.`);
    }
    return;
  }

  const header =
    result.mode === 'repo'
      ? `✗ ${result.violations.length} violation${result.violations.length === 1 ? '' : 's'} across ${ruleCount} rule${ruleCount === 1 ? '' : 's'}${silencedText}:`
      : `✗ ${result.violations.length} new violation${result.violations.length === 1 ? '' : 's'} (${result.baseline_count} pre-existing grandfathered)${silencedText}:`;
  console.log(header);
  for (const v of result.violations) {
    console.log('');
    console.log(`  [${v.rule_id}]`);
    console.log(`  ${v.message}`);
    if (v.location.kind === 'node') {
      const loc = v.location.line ? `${v.location.file_path}:${v.location.line}` : v.location.file_path;
      console.log(`  at ${v.location.qualified_name}  (${loc})`);
    } else {
      console.log(`  at ${v.location.file_path}`);
    }
  }
  console.log('');
  console.log(
    `  Options: record exception · time-bounded exception · supersede rule · abort change`,
  );
}

/**
 * Re-run the miner at derive()'s default thresholds so candidates here
 * match what's in `.neatcode/skills.candidates.yaml`. If the user ran
 * `derive --threshold 0.85` to surface medium-confidence candidates,
 * re-run that derive before `accept` to keep the file in sync.
 */
function mineAllCandidates(
  repoRoot: string,
  rejectedPath: string,
): SkillCandidate[] {
  const dbPath = join(repoRoot, '.neatcode', 'graph.db');
  const db = new Database(dbPath, { readonly: true });
  try {
    const result = derive(db, {
      maxCandidates: 1000,
      rejectedIds: readRejectedIds(rejectedPath),
    });
    return result.candidates;
  } finally {
    db.close();
  }
}
