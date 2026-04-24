# PRD — neetcode (OSS Repo Intelligence Engine)

**Version:** v0.2  
**Date:** 2026-04-28

---

## 1. Product Summary

Build an open-source repo intelligence engine that gives AI coding tools (Claude Code, Cursor, future agents) persistent understanding of a repository.

It should:

1. Learn custom skills from an existing repo so AI generates code following the same architecture and coding patterns.
2. Preserve tribal knowledge so new developers can understand how the codebase works quickly.
3. Maintain time-aware decision memory for business logic that changes over time.
4. Provide structured context to AI tools through MCP / CLI.

---

## 2. Core Problem

Current AI coding tools are weak in real repositories because they:

- Re-read code repeatedly (waste tokens/time)
- Lack persistent understanding of architecture
- Generate code inconsistent with repo conventions
- Ignore team patterns and hidden engineering rules
- Cannot explain legacy systems clearly to new developers
- Forget prior decisions and tribal knowledge
- Surface stale business rules that changed months ago

This causes:

- Low trust in AI-generated code
- Slow onboarding
- Repetitive code reviews
- Broken architecture over time
- Wrong implementation of outdated business logic

---

## 3. Target User (Initial ICP)

### Primary

Small to mid engineering teams using Claude Code / Cursor with:

- TypeScript / NestJS / Node.js backends
- 5–30 engineers
- Existing production repo
- Need faster AI-assisted development

### Secondary

OSS maintainers and solo developers managing medium-large repos.

---

## 4. Core Value Proposition

> Make Claude/Cursor code like it already knows your repo — and help new developers understand it instantly.

---

## 5. Product Goals

### Goal A — Custom Skills for Repo-Aware Code Generation

Learn patterns from codebase:

- Folder structure
- Naming conventions
- Layering rules
- Service/controller/repository flow
- DTO / schema patterns
- Error handling style
- Test structure

Use these skills to guide AI code generation.

### Goal B — Tribal Knowledge for Developers

Allow users to ask:

- How does auth work here?
- Where is refund retry logic?
- Why do we use BillingService?
- What files are involved in invoice creation?

Return contextual answers from code graph + stored memory.

### Goal C — Living Decision Memory

Track changing business logic with time-aware records.

Examples:

- Refunds disabled due regulator rule in 2024
- Re-enabled in 2025
- Partial refunds only in 2026

Every answer should prioritize current policy, then show history.

### Goal D — AI Tool Integration

Expose repo intelligence through:

- MCP server
- CLI
- Future IDE integrations

---

## 6. Non-Goals (v0.2)

Do not build now:

- Full SaaS dashboard
- Multi-language support beyond TypeScript initially
- Full code editing IDE
- Hosted cloud sync
- Fancy graph visualization
- Autonomous code-writing agent
- Complex vector DB stack
- 20 integrations

---

## 7. MVP Scope (v0.2)

### Feature 1 — Repo Analyzer

Input a TypeScript repo and extract:

- files
- classes
- functions
- imports
- call relationships
- NestJS modules/controllers/services

### Feature 2 — Skill Generator

Generate repo-specific rules.

### Feature 3 — Query Engine

CLI / MCP queries:

```bash
neetcode ask "how auth works?"
neetcode ask "where are refunds handled?"
neetcode ask "show files related to subscriptions"
```

### Feature 4 — Validation Engine

Validate AI-generated code or diffs:

- controller accessing DB directly
- missing DTO
- wrong file placement
- naming mismatch

### Feature 5 — Tribal Memory Store

Manual notes + docs + engineering decisions.

### Feature 6 — Decision Memory Store

Versioned business-rule records:

```json
{
  "topic": "refund_policy",
  "status": "active",
  "effective_from": "2026-01-10",
  "supersedes": "refund_policy_v2",
  "summary": "Partial refunds enabled only for subscription plans"
}
```

---

## 8. User Workflows

### Workflow A — AI Coding

Developer asks:

> Add invoice retry endpoint

System provides:

- related files
- similar modules
- repo skill rules
- validations

### Workflow B — New Developer Onboarding

New dev asks:

> How does auth work here?

System returns:

- auth module
- guards/middleware
- flow files
- tribal notes

### Workflow C — Current Business Logic

User asks:

> How do refunds work?

System returns:

1. Current active rule
2. Timeline of past changes
3. Relevant files/configs

### Workflow D — Code Review Guardrail

```bash
neetcode validate patch.diff
```

Returns violations against repo patterns.

---

## 9. Functional Requirements

### Parsing

- Must support TypeScript repos
- Incremental re-indexing on file change

### Storage

- Local-first
- SQLite default
- Markdown / JSON memory entries in repo

### Query

- Fast (<3 sec common queries)

### Integration

- CLI usable in <5 min setup
- MCP support

---

## 10. Technical Architecture

### Layer 1 — Structural Graph

AST parsing (ts-morph)

Nodes:

- files
- classes
- methods
- modules

Edges:

- imports
- calls
- provides
- uses

### Layer 2 — Skill Layer

Derived conventions/rules from codebase.

### Layer 3 — Memory Layer

Notes + docs + engineering decisions.

### Layer 4 — Decision Layer

Time-versioned business logic memory.

### Layer 5 — Retrieval Layer

repo -> package -> module -> file -> symbol

### Layer 6 — Interface Layer

- CLI
- MCP

---

## 11. Suggested Repo Files

```text
.neetcode/
  skills.json
  graph.db
  memory/
  decisions/
```

---

## 12. CLI Commands

```bash
neetcode init
neetcode sync
neetcode ask "<query>"
neetcode skills
neetcode validate <file.diff>
neetcode note "<text>"
neetcode decision add
neetcode mcp
```

---

## 13. Success Metrics (60 Days)

- 1,000 GitHub stars
- 200 installs
- 25 weekly active users
- 10 repos using validation
- 20 decision-memory entries created by users

---

## 14. Risks

### Scope explosion

Mitigation: TS only + CLI first.

### Weak retrieval quality

Mitigation: graph + summaries.

### Stale memory

Mitigation: statuses, supersedes chain, confidence decay.

### AI vendors copy features

Mitigation: focus on repo memory + enforcement.

---

## 15. Future Roadmap

- Python / Go support
- Shared team memory cloud
- PR bot reviews
- IDE plugin
- Org-wide policies
- Self-hosted enterprise edition

---

## 16. Final Positioning Statement

> Open-source repo intelligence engine that teaches Claude/Cursor how your team actually builds software.

---

## 17. Immediate Build Priority

1. AST parser
2. Graph schema
3. CLI ask command
4. Skill extraction
5. Decision memory model
6. MCP adapter
7. Validation engine basic rules

---

## Founder Note

Optimize for:

> Installed in 10 minutes, useful in 1 hour.
