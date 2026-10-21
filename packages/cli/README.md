# @neatcodeai/cli

[![npm version](https://img.shields.io/npm/v/@neatcodeai/cli?color=cb3837&logo=npm)](https://www.npmjs.com/package/@neatcodeai/cli)
[![license](https://img.shields.io/npm/l/@neatcodeai/cli?color=green)](https://github.com/HitmanDark07/neatcodeai/blob/main/LICENSE)
[![node](https://img.shields.io/node/v/@neatcodeai/cli?color=339933&logo=nodedotjs)](https://nodejs.org)

The `neatcode` CLI — entry point for the [neatcode](https://github.com/HitmanDark07/neatcodeai) repo intelligence engine.

> Local-first AST graph + heuristic miner + MCP server for AI coding agents (Claude Code, Cursor, Codex). Deterministic, no LLM in the hot path.

This package bundles both binaries — `neatcode` (CLI) and `neatcode-mcp` (MCP stdio server) — through dependencies on `@neatcodeai/core` and `@neatcodeai/mcp`.

## Install

```bash
npm i -g @neatcodeai/cli
# or run ad-hoc
npx @neatcodeai/cli --help
```

## Quickstart — 3 commands

```bash
# 1. Index your TypeScript repo
cd ~/your/typescript/repo
neatcode init

# 2. Wire it into Claude Code
neatcode claude install

# 3. Restart Claude Code. The agent now has 12 MCP tools.
```

> **Founder's target:** *installed in 10 minutes, useful in 1 hour.*

## Common commands

| Command | What it does |
| --- | --- |
| `neatcode init` | First-time setup — indexes the repo, mines convention candidates, drops `REPO_OVERVIEW.md`. |
| `neatcode sync [--force]` | Re-index changed files (content-hash cached). |
| `neatcode ask "<question>"` | Ad-hoc graph query from the terminal. |
| `neatcode skills derive` | Mine the graph for high-coverage convention candidates. |
| `neatcode skills accept --all --confidence high` | Promote miner candidates into `skills.yaml`. |
| `neatcode validate [<files...>]` | Validate the graph (or a planned diff) against active rules. |
| `neatcode claude install` | Merge `.mcp.json`, append MCP guidance to `CLAUDE.md`. |
| `neatcode claude uninstall` | Reverse the install. |

Run `neatcode --help` for the full surface, or see the [main README](https://github.com/HitmanDark07/neatcodeai#readme) for the architecture overview, MCP tool reference, and rule-mining design.

## What it creates

```text
<repo>/
├── .neatcodeignore                team-shared excludes
└── .neatcode/
    ├── graph.db                   SQLite AST graph
    ├── skills.candidates.yaml     miner proposals
    ├── REPO_OVERVIEW.md           session-start brief for the agent
    ├── plans/  specs/             skill scaffolds (committed)
    ├── skills.yaml                active rules (created on first accept)
    └── decisions.yaml             append-only exception log
```

Add the regeneratable bits to your `.gitignore`:

```gitignore
.neatcode/graph.db*
.neatcode/skills.candidates.yaml
.neatcode/skills.local.yaml
.neatcode/mcp.log
```

## Compatibility

- Node 20+
- TypeScript 5.0 → 5.7+ in your indexed repo (uses `ts-morph` 24.x)
- `.ts` and `.tsx` indexed; `.d.ts` and `.generated.ts(x)` skipped
- ESM, CommonJS, mixed — output target doesn't matter
- NestJS, React, Next.js, Express, Fastify, Angular auto-detected

## Documentation

Full architecture, MCP tool reference, rule-mining design, and roadmap → [github.com/HitmanDark07/neatcodeai](https://github.com/HitmanDark07/neatcodeai#readme)

## License

[MIT](https://github.com/HitmanDark07/neatcodeai/blob/main/LICENSE)
