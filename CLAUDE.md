# CLAUDE.md

Guidance for Claude Code working in this repository.

## Repository Status

Monorepo scaffolded (pnpm workspaces + TypeScript + tsup + Vitest). Three packages under `packages/`:

- `@neatcodeai/core` — parser, graph, sync, query (consumed by cli + mcp)
- `@neatcodeai/cli` — binary `neatcode` (ESM, shebang via tsup banner)
- `@neatcodeai/mcp` — MCP stdio server `neatcode-mcp` (11 tools wired)

**Working end-to-end:** `neatcode init` + `neatcode sync` + `neatcode ask` against a TS repo (ts-morph parser → SQLite graph at `.neatcode/graph.db`), with file-hash cache, `.neatcodeignore` honoring, batched transactions, and confidence labels on nodes/edges. MCP server exposes 11 tools over stdio (`query_graph`, `find_node`, `trace_flow`, `validate_diff`, `get_rules`, `propose_rule_from_prompt`, `accept_proposed_rule`, `derive_candidates`, `accept_derived_candidates`, `get_repo_overview`, `add_note`). Test suite via `pnpm test` (vitest).

The PRD (`repo-brain-prd-v0.2.md`) is the spec; the locked v0.1 design lives in Claude memory (`project_v01_design.md`) and supersedes any conflicting line in this file.

## Build / Test / Run

```bash
pnpm install              # one-time setup (auto-builds better-sqlite3 native module)
pnpm build                # build all three packages
pnpm typecheck            # tsc --noEmit across packages
pnpm test                 # vitest run (root config)
pnpm test:watch           # vitest watch
pnpm clean                # remove dist/ from each package

# Smoke-test the CLI after build
node packages/cli/dist/index.js --help
```

`@neatcodeai/core` re-exports from `./dist/index.js` (ESM, dts emitted). `@neatcodeai/mcp` depends on it via `workspace:*`. `@neatcodeai/cli` depends on **both** core and mcp (so `npm i -g @neatcodeai/cli` puts `neatcode` and `neatcode-mcp` on `PATH` in one shot — added in v0.1.1).

## MCP server: wiring to Claude Code

The repo ships an `.mcp.json` at the root that points Claude Code at the locally-built `neatcode-mcp` binary (absolute path). When you open Claude Code in this repo, it reads `.mcp.json` and starts the server.

To use against another repo, run `neatcode claude install` in that repo (writes/merges `.mcp.json` automatically), then `neatcode init` so `.neatcode/graph.db` exists. Cursor and Codex installers are not yet built.

Server logs go to stderr and to `<repoRoot>/.neatcode/mcp.log`. The DB is opened read-only; a concurrent `neatcode sync` will not block tool calls.

## Monorepo Conventions

- Node 20+, ESM only, TypeScript strict, `verbatimModuleSyntax: true`, `noUncheckedIndexedAccess: true`.
- Each package extends `tsconfig.base.json`. tsup builds to `dist/`. CLI/MCP entries get a `#!/usr/bin/env node` banner.
- Native build scripts (`better-sqlite3`, `esbuild`) are explicitly allow-listed via `pnpm.onlyBuiltDependencies`.

## Product Context (locked v0.1)

**Project:** neatcode — local-first OSS repo intelligence engine for AI coding tools (Claude Code, Cursor, Codex). TypeScript-only via `ts-morph`. NestJS-aware as first class.

**Storage:** SQLite at `.neatcode/graph.db` (gitignored, regeneratable). Polymorphic `nodes` + `edges` tables with `kind` discriminator and `extra` JSON for kind-specific fields. Repo-root-relative `qualified_name` is the FK between tables. Confidence labels on nodes/edges: `EXTRACTED` | `INFERRED` | `AMBIGUOUS` (validation never enforces rules built only on AMBIGUOUS).

**Memory model:** Skills + decisions are unified via prompt-driven capture, not separate features.

- `.neatcode/skills.yaml` (committed, team-shared) and `.neatcode/skills.local.yaml` (gitignored, personal) are the source of truth for active rules.
- `.neatcode/decisions.yaml` is an append-only timeline (every exception / supersession recorded with `effective_from`).
- `.neatcode/memory/` is free-form Markdown tribal notes.
- `.neatcode/REPO_OVERVIEW.md` is auto-generated each sync — the one-page assistant context.
- `.neatcodeignore` at repo root (gitignore syntax) excludes paths.

**Rule sources** all write into the same skills.yaml:

1. *User-authored via prompts* — MCP intercepts prompts containing rule-language (must / never / always / going forward / no longer / ban / forbid / require), proposes structured rule, user confirms. Local keyword classifier, no LLM in hot path.
2. *Heuristic* — `neatcode skills derive` mines the graph deterministically (auto-runs on first init).
3. *Agent-proposed* — `neatcode skills derive --with-agent` (v0.2 only).

No framework rule packs (no Nest pack, no Django pack). Rules emerge per-repo.

**Rule primitives (six):** `decorator-required`, `annotation-forbidden`, `import-forbidden`, `edge-forbidden`, `folder-naming-convention`, `naming-pattern`. Layer constraints expressed via `edge-forbidden`.

**Validation:** Bidirectional. Graph-based trigger (the diff the agent plans), not text matching. When a diff breaks a rule, four-option UX: one-time exception / time-bounded exception / supersede / abort. Default rule scope is `new` (grandfather existing code).

**Interfaces:** CLI commands per PRD §12. MCP tools (post-v0.1, the original 7-lock has expired): `query_graph`, `find_node`, `get_rules`, `validate_diff`, `add_note`, `propose_rule_from_prompt`, `accept_proposed_rule`, `derive_candidates`, `accept_derived_candidates`, `get_repo_overview`, `trace_flow` — 11 total. Platform installers for v0.1: `neatcode {claude|cursor|codex} install`.

**Tool surface policy:** the v0.1 7-lock prevented scope creep during initial buildout. Post-v0.1 (after the rule-lifecycle tools all shipped), the cap expired. New tools are still gatekept by design justification — each addition needs a use case the existing tools can't serve cleanly. `trace_flow` was the first post-v0.1 addition because flow traversal is conceptually distinct from `query_graph`'s search semantics, and folding it into a mode hurt discoverability.

## Build Priority

1. ✅ AST parser (`@neatcodeai/core/src/parser/`) — ts-morph adapter, decorator-aware
2. ✅ Graph schema + migrations (`@neatcodeai/core/src/schema/`) — SQLite tables per locked design
3. ✅ `neatcode init` + `sync` (CLI) — parser → schema, file-hash cache, batched inserts
4. ✅ `neatcode ask` (CLI) — graph traversal, deterministic, no LLM
5. ⏳ Skill primitives + heuristic derivation — `neatcode skills derive` ships 4 of 6 primitives (decorator-required, annotation-forbidden, naming-pattern with suffix + version-tag helpers, folder-naming-convention); writes `.neatcode/skills.candidates.yaml`; auto-runs on first `init`. Pending: `import-forbidden`, `edge-forbidden`; layered/sub-folder scoping.
6. ✅ MCP adapter — 11 tools live (discovery: `query_graph`, `find_node`, `trace_flow`, `get_repo_overview`; rules: `get_rules`, `validate_diff`, `propose_rule_from_prompt`, `accept_proposed_rule`, `derive_candidates`, `accept_derived_candidates`; memory: `add_note`)
7. ✅ Validation engine + four-option UX
8. Platform installers — ✅ `neatcode claude install` (merges into `.mcp.json` + appends MCP guidance to `CLAUDE.md`); cursor / codex pending
9. ✅ REPO_OVERVIEW.md generator (auto-written each sync)

Cold-index strategy for v0.1 is single-threaded ts-morph + file-hash cache + batched transactions. Workers deferred until measurements show we need them. Dogfood target: Cal.com `apps/api/v2`.

## Founder's Optimization Target

> Installed in 10 minutes, useful in 1 hour.

Bias toward zero-config defaults and fast first-run feedback over completeness. First-run flow: `init` → detect framework → index → auto-run heuristic derivation → user reviews ~10 candidate rules → REPO_OVERVIEW.md generated → prompt the user to run `neatcode {claude|cursor|codex} install`.

## Hard Rules

- Do not add framework rule packs (no Nest pack etc.). Rules derive per-repo.
- Do not bake TS-isms into schema columns. Decorators / generics / JSX live in `extra` JSON.
- Do not put absolute paths in `qualified_name`. Repo-root-relative only.
- Do not enforce rules built only on AMBIGUOUS edges.
- Do not solve general NestJS DI in v0.1 — treat `@Module({ providers, controllers, imports })` arrays as direct edges and stop there.
