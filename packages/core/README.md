# @neatcodeai/core

[![npm version](https://img.shields.io/npm/v/@neatcodeai/core?color=cb3837&logo=npm)](https://www.npmjs.com/package/@neatcodeai/core)
[![license](https://img.shields.io/npm/l/@neatcodeai/core?color=green)](https://github.com/HitmanDark07/neatcodeai/blob/main/LICENSE)
[![types](https://img.shields.io/badge/types-strict-3178c6?logo=typescript)](https://github.com/HitmanDark07/neatcodeai#typescript-compatibility)

The library kernel of the [neatcode](https://github.com/HitmanDark07/neatcodeai) repo intelligence engine — parser, polymorphic graph, query engine, and skill miner.

> Looking for the CLI? Install **`@neatcodeai/cli`** instead — it pulls this in.
> This package is for programmatic use: build your own indexer, MCP host, or custom validator on top of the same primitives.

## Install

```bash
npm i @neatcodeai/core
```

## API surface (typed)

```ts
import {
  Database,                  // SQLite-backed polymorphic graph
  TypeScriptAdapter,         // ts-morph language adapter
  indexRepo,                 // walk + parse + persist
  ask,                       // graph traversal query
  derive,                    // heuristic miner
  renderYaml,                // skills.candidates.yaml emitter
  validateRepo,              // run rules over the whole graph
  validateDiff,              // run rules over a planned diff
  writeRepoOverview,         // emit REPO_OVERVIEW.md
  type NodeRow,
  type EdgeRow,
  type SkillCandidate,
  type ActiveRule,
  type Confidence,           // 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'
} from '@neatcodeai/core';
```

## Minimal example

```ts
import { Database, TypeScriptAdapter, indexRepo, ask } from '@neatcodeai/core';

const db = new Database('.neatcode/graph.db');
await indexRepo({ repoRoot: process.cwd(), db, adapter: new TypeScriptAdapter() });

const result = ask(db, 'where do we handle booking cancellation?', { limit: 5 });
for (const hit of result.hits) console.log(hit.node.qualified_name, hit.score);

db.close();
```

## What's in the graph

- **Polymorphic schema** — `nodes` + `edges` tables with a `kind` discriminator and a per-kind `extra` JSON column
- **Repo-root-relative `qualified_name`** as the cross-table FK
- **Confidence labels** on every relationship (`EXTRACTED` | `INFERRED` | `AMBIGUOUS`); rules built solely on `AMBIGUOUS` edges never enforce
- **Decorator-aware** — Stage-3 standard + experimental decorators; `effective_decorators` for class+method composites
- **Cross-file call-graph** via the TypeScript TypeChecker

## Compatibility

- Node 20+
- TypeScript 5.0 → 5.7+ in your indexed repo (`ts-morph` 24.x)
- `.ts` and `.tsx`; `.d.ts` and `.generated.ts(x)` excluded
- ESM only (this package)

## Documentation

Architecture, schema reference, miner internals, and design decisions: [github.com/HitmanDark07/neatcodeai](https://github.com/HitmanDark07/neatcodeai#readme).

## License

[MIT](https://github.com/HitmanDark07/neatcodeai/blob/main/LICENSE)
