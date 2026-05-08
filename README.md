# neatcode

A local-first repo intelligence engine for AI coding tools (Claude Code, Cursor, Codex). It indexes your TypeScript repo into a graph, derives the conventions your codebase already follows, and validates planned changes against them — all deterministic, no LLM in the hot path.

The agent in your IDE talks to neatcode over MCP. neatcode answers structural questions ("what controllers exist?", "what does this service depend on?"), surfaces your project's conventions ("@Controller classes end in `Controller`"), and flags violations before bad code lands.

> **Status: v0.1.** TypeScript-only via [ts-morph](https://github.com/dsherret/ts-morph). NestJS-aware as a first-class citizen. The 7 MCP tools, validation engine with four-option exception UX, and heuristic skills miner are all live. Cursor and Codex installers are pending.

---

## Why use it

- **Agents stop guessing.** Instead of grepping the repo, the agent calls structured tools (`query_graph`, `find_node`, `get_repo_overview`) backed by a real AST graph.
- **Conventions emerge per-repo.** No framework rule packs. The miner derives "your @Module classes end in `Module`" from the existing code; you accept the keepers.
- **Validation runs on the planned diff.** Before the agent writes a controller called `BookingHandler`, neatcode flags it against your `naming-pattern:Controller→Controller` rule.
- **Deterministic.** No LLM call in the server. The agent is the brain; neatcode is the body.
- **Local-first.** Everything lives in `.neatcode/` next to the repo. SQLite graph (gitignored), YAML rules (committed), append-only decision log.

---

## Install + use in one command flow

```bash
# 1. Build the binaries (one-time)
pnpm install
pnpm build

# 2. Index a repo
cd ~/your/repo
node /path/to/neatcode/packages/cli/dist/index.js init

# 3. Wire it into Claude Code (writes/merges .mcp.json)
node /path/to/neatcode/packages/cli/dist/index.js claude install

# 4. Restart Claude Code. The agent now has the 7 MCP tools.
```

That's the founder target: **installed in 10 minutes, useful in 1 hour.**

After `init`, the agent immediately sees:
- `.neatcode/REPO_OVERVIEW.md` — file/node counts, frameworks, top symbols, layout, active rules
- `.neatcode/skills.candidates.yaml` — proposed conventions the miner found

---

## The lifecycle

```
init ──► sync ──► derive ──► accept ──► validate ──► exception (when needed)
  ▲                                       │
  └───────────────────────────────────────┘
            re-run sync after edits
```

### `neatcode init`
First-time setup. Creates `.neatcode/`, indexes every TypeScript file with ts-morph, writes the SQLite graph, runs the heuristic miner, drops `REPO_OVERVIEW.md`. Cold init on cal.com (~5,000 files) takes ~5 seconds.

### `neatcode sync` `[--force]`
Re-index changed files. Uses content-hash caching, so editing 3 files re-parses only those 3. Run it after a commit or branch switch. Regenerates `REPO_OVERVIEW.md`.

### `neatcode skills derive` `[--threshold 0.85] [--min-population 3]`
Mine the graph for high-coverage patterns. Writes `.neatcode/skills.candidates.yaml`. Rules emerge per-repo across three primitives:
- **`decorator-required`** — *"classes with @ApiTags also have @Controller (8/8)"*
- **`naming-pattern`** — *"classes with @Module end in `Module` (45/45)"*
- **`folder-naming-convention`** — *"files in `apps/api/services/` end with `.service.ts`"*

Strips trailing version tags (`_2024_08_13`), respects natural-boundary suffixes (no `rvice.ts` fragments), supports multi-suffix rules (`[.test.ts, .test.tsx]`), and path-scopes folders when bare-folder coverage is poor.

### `neatcode skills accept <id>` `[--all] [--confidence high|medium] [--local]`
Promote candidates into `.neatcode/skills.yaml` (committed) or `.neatcode/skills.local.yaml` (gitignored). Idempotent. `--all --confidence high` is the typical first move.

### `neatcode skills reject <id>` `[--reason "..."]`
Mark a candidate as rejected so the next `derive` skips it.

### `neatcode validate` `[<files...>] [--json]`
- **No args:** check the whole graph against active rules. Exit 0 if clean.
- **With files:** treat them as a planned diff. Pre-existing offenders are *grandfathered* under `scope: "new"` rules; only new violations fire.

When a violation surfaces, four options are offered: **record exception**, **time-bounded exception**, **supersede the rule**, or **abort the change**.

### `neatcode exception add <rule_id> <location>` `[--days N] [--reason "..."]`
Silence a specific violation. `<location>` is either a `qualified_name` (e.g. `src/foo.ts::OldHandler`) or a file path. With `--days N`, the exception auto-expires.

### `neatcode exception list` / `neatcode exception revoke <rule_id> <location>`
Inspect and revoke exceptions. Revokes are append-only — they don't delete the original entry.

---

## How rules are authored

Three sources, all writing to the same `skills.yaml` lifecycle:

1. **Heuristic mining** — `neatcode skills derive` scans the graph and proposes candidates above the coverage threshold. Three primitives covered.
2. **User prompts** — when the user says *"all classes with @Controller must use @UseGuards"* in the agent, the agent calls `propose_rule_from_prompt` (a local keyword classifier — no LLM in the loop) which extracts a structured candidate. The user confirms; the agent runs `neatcode skills accept`.
3. **Manual** — hand-edit `.neatcode/skills.yaml`. The format is documented and stable.

Rules are validated bidirectionally: **a diff that violates a rule** triggers the four-option UX; **a rule that no longer matches the codebase** can be superseded with a logged decision.

---

## The 7 MCP tools

The locked v0.1 surface. The agent calls these; neatcode answers deterministically.

| Tool | When to call |
|---|---|
| `get_repo_overview` | Once at session start. Returns file/node counts, frameworks detected, top-level layout, top-referenced symbols, active rules summary, dirty-file notice. |
| `query_graph` | "What handles X?", "what calls Y?", "what depends on Z?" — keyword-scored search over the graph with optional 1-hop expansion and `effective_decorators` for NestJS guards/interceptors. |
| `find_node` | Exact lookup by name or qualified name. Returns the node with its merged class+method decorators. |
| `add_note` | Persist a fact the user just shared. Appends to `.neatcode/memory/notes-YYYY-MM-DD.md`. |
| `get_rules` | Curation tool. Returns active rules + candidates (with `already_active` / `previously_rejected` flags + `sample_matches`) + rejected list + repo context (frameworks, package layout, file counts). |
| `validate_diff` | Pre-flight check on a planned change. Pass `{ changes: [{ path, content }] }` or no args for whole-repo. Returns violations + the four-option `suggestions` block. |
| `propose_rule_from_prompt` | Inspect a user utterance for rule-language. Returns `{ detected, proposed_rule, already_active, previously_rejected, message }`. |

---

## What's in `.neatcode/`

```
.neatcode/
├── graph.db                      ← SQLite, gitignored, regeneratable
├── skills.yaml                   ← active rules, committed
├── skills.local.yaml             ← personal rules, gitignored
├── skills.candidates.yaml        ← miner proposals, regenerated
├── skills.rejected.yaml          ← user-rejected candidates
├── decisions.yaml                ← append-only exception/supersede log
├── memory/                       ← free-form Markdown notes (add_note)
├── REPO_OVERVIEW.md              ← auto-generated session-start context
└── mcp.log                       ← MCP server logs (stderr → file)
```

`graph.db` and `*.local.yaml` should go in `.gitignore`. Everything else is committed and forms the team-shared "memory" of the repo.

---

## Skill primitives

Each rule is one of six primitives. Three are heuristically derivable; three are user-authored via prompts.

| Primitive | Heuristic | Example |
|---|---|---|
| `decorator-required` | ✅ | classes with `@ApiTags` must also have `@Controller` |
| `naming-pattern` | ✅ | classes with `@Module` end with `"Module"` |
| `folder-naming-convention` | ✅ | files in `apps/api/services/` end with `.service.ts` |
| `decorator-forbidden` | via prompt | `never use @deprecated on public methods` |
| `import-forbidden` | via prompt | `never import from packages/internal/` |
| `edge-forbidden` | via prompt | `controllers must not call repositories directly` |

Layer constraints (e.g. *"controllers can't reach repositories"*) are expressed via `edge-forbidden`.

---

## Default rule scope: `new`

Per the locked design, rules default to `scope: "new"` — pre-existing violations are *grandfathered*. Only code introduced after the rule was promoted gets checked. To enforce against existing code, set `scope: "all"` in the rule YAML.

This avoids the classic problem of "we accepted 30 conventions and now CI is on fire."

---

## Develop

```bash
pnpm install              # one-time, builds better-sqlite3 native module
pnpm build                # build all three packages
pnpm typecheck            # tsc --noEmit across packages
pnpm test                 # vitest run
pnpm test:watch           # vitest watch
pnpm clean                # remove dist/

# Smoke-test the CLI after build
node packages/cli/dist/index.js --help
```

The monorepo has three packages under `packages/`:
- `@neatcode/core` — parser (ts-morph), graph (SQLite), miner, validator. Pure ESM, no Node-only assumptions in the engine.
- `@neatcode/cli` — `neatcode` binary. Commander-based.
- `@neatcode/mcp` — `neatcode-mcp` stdio server. Spawned by Claude Code via `.mcp.json`.

Node 20+, TypeScript strict + `verbatimModuleSyntax`. ESM only.

---

## Architecture in one paragraph

Files are parsed by ts-morph into a polymorphic `nodes` + `edges` graph stored in SQLite at `.neatcode/graph.db`. Every relationship gets a confidence label (`EXTRACTED` | `INFERRED` | `AMBIGUOUS`); the validator never fires on rules built solely from `AMBIGUOUS` edges. The graph drives both the agent's structural queries (`query_graph`, `find_node`) and the rule miner (`derive`). Active rules live in `skills.yaml`; the validator filters violations against active exceptions in `decisions.yaml` before reporting. Repo-root-relative `qualified_name` is the FK that ties everything together. There's no LLM in the hot path of any tool — the LLM lives in the agent harness (Claude Code, Cursor, Codex), and neatcode is the spine that connects the agent to the graph.

---

## Hard rules

- Don't add framework rule packs. Conventions emerge per-repo.
- Don't bake TS-isms into schema columns. Decorators / generics / JSX live in `extra` JSON.
- Don't put absolute paths in `qualified_name`. Repo-root-relative only.
- Don't enforce rules built only on `AMBIGUOUS` edges.
- Don't solve general NestJS DI in v0.1 — `@Module({ providers, controllers, imports })` arrays become direct edges and we stop there.

---

## License

MIT
