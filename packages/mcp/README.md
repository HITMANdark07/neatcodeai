# @neatcodeai/mcp

[![npm version](https://img.shields.io/npm/v/@neatcodeai/mcp?color=cb3837&logo=npm)](https://www.npmjs.com/package/@neatcodeai/mcp)
[![license](https://img.shields.io/npm/l/@neatcodeai/mcp?color=green)](https://github.com/HitmanDark07/neatcodeai/blob/main/LICENSE)

The bare `neatcode-mcp` stdio server for the [neatcode](https://github.com/HitmanDark07/neatcodeai) repo intelligence engine.

> 99% of users want **`@neatcodeai/cli`** instead — it pulls this in as a dependency and gives you the indexer, miner, validator, and the `neatcode claude install` command that wires this server into Claude Code automatically.

This package is for advanced users who want to run the MCP server directly (custom hosts, container images, or non-Claude MCP clients).

## Install

```bash
npm i -g @neatcodeai/mcp
```

## Run

```bash
neatcode-mcp                      # stdio MCP server, reads from cwd's .neatcode/graph.db
```

The server reads `.neatcode/graph.db` (built by `neatcode init` from `@neatcodeai/cli`) **read-only**, so a concurrent `neatcode sync` won't block tool calls. Logs go to stderr and to `.neatcode/mcp.log`.

## Wiring it into Claude Code manually

```jsonc
// .mcp.json at your repo root
{
  "mcpServers": {
    "neatcode": {
      "command": "neatcode-mcp"
    }
  }
}
```

Or use absolute paths:

```jsonc
{
  "mcpServers": {
    "neatcode": {
      "command": "node",
      "args": ["/abs/path/to/node_modules/@neatcodeai/mcp/dist/index.js"]
    }
  }
}
```

## The 12 tools

| Tool | Purpose |
| --- | --- |
| `query_graph` | Keyword-scored search over the AST graph |
| `find_node` | Exact lookup by name or `qualified_name` |
| `trace_flow` | Multi-hop call-chain traversal |
| `get_source` | Lines of one symbol or a range of an indexed file (max 150 lines) |
| `validate_diff` | Pre-flight check on a planned diff |
| `get_rules` | Active rules + candidates + rejected list |
| `propose_rule_from_prompt` | Inspect a user utterance for rule-language |
| `accept_proposed_rule` | Promote a proposed rule into `skills.yaml` |
| `derive_candidates` | Run the heuristic miner on demand |
| `accept_derived_candidates` | Bulk-accept miner candidates |
| `add_note` | Persist a fact into `.neatcode/memory/` |
| `get_repo_overview` | One-page session-start brief |

All deterministic. No LLM call inside the server.

Full schemas, examples, and architecture: [github.com/HitmanDark07/neatcodeai](https://github.com/HitmanDark07/neatcodeai#readme).

## Compatibility

- Node 20+
- ESM only

## License

[MIT](https://github.com/HitmanDark07/neatcodeai/blob/main/LICENSE)
