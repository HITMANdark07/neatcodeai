export interface Migration {
  version: number;
  sql: string;
}

const m001 = /* sql */ `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS nodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    qualified_name TEXT NOT NULL UNIQUE,
    file_path TEXT NOT NULL,
    line_start INTEGER,
    line_end INTEGER,
    parent_qualified TEXT,
    extra TEXT NOT NULL DEFAULT '{}',
    file_hash TEXT,
    confidence TEXT NOT NULL DEFAULT 'EXTRACTED'
        CHECK(confidence IN ('EXTRACTED', 'INFERRED', 'AMBIGUOUS')),
    centrality_score REAL NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nodes_kind         ON nodes(kind);
CREATE INDEX IF NOT EXISTS idx_nodes_file         ON nodes(file_path);
CREATE INDEX IF NOT EXISTS idx_nodes_parent       ON nodes(parent_qualified);
CREATE INDEX IF NOT EXISTS idx_nodes_centrality   ON nodes(centrality_score DESC);

CREATE TABLE IF NOT EXISTS edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    source_qualified TEXT NOT NULL,
    target_qualified TEXT NOT NULL,
    file_path TEXT NOT NULL,
    line INTEGER NOT NULL DEFAULT 0,
    confidence TEXT NOT NULL DEFAULT 'EXTRACTED'
        CHECK(confidence IN ('EXTRACTED', 'INFERRED', 'AMBIGUOUS')),
    extra TEXT NOT NULL DEFAULT '{}',
    updated_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_qualified);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_qualified);
CREATE INDEX IF NOT EXISTS idx_edges_kind   ON edges(kind);
CREATE INDEX IF NOT EXISTS idx_edges_file   ON edges(file_path);

CREATE TABLE IF NOT EXISTS files (
    file_path TEXT PRIMARY KEY,
    file_hash TEXT NOT NULL,
    last_indexed_at REAL NOT NULL,
    parse_status TEXT NOT NULL DEFAULT 'ok'
        CHECK(parse_status IN ('ok', 'failed', 'skipped')),
    parse_error TEXT
);

CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    body TEXT NOT NULL,
    related_paths TEXT NOT NULL DEFAULT '[]',
    tags TEXT NOT NULL DEFAULT '[]',
    author TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'new'
        CHECK(scope IN ('new', 'existing', 'both')),
    severity TEXT NOT NULL DEFAULT 'warn'
        CHECK(severity IN ('error', 'warn', 'info')),
    rationale TEXT,
    source TEXT NOT NULL
        CHECK(source IN ('user-authored', 'heuristic', 'agent')),
    visibility TEXT NOT NULL DEFAULT 'team'
        CHECK(visibility IN ('team', 'personal')),
    effective_from REAL NOT NULL,
    superseded_by TEXT,
    body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    skill_id TEXT NOT NULL,
    action TEXT NOT NULL
        CHECK(action IN ('created', 'superseded', 'retired', 'exception_granted')),
    timestamp REAL NOT NULL,
    actor TEXT,
    prompt_text TEXT,
    rule_snapshot TEXT NOT NULL,
    related_decision_id INTEGER
);

CREATE INDEX IF NOT EXISTS idx_decisions_skill ON decisions(skill_id);
CREATE INDEX IF NOT EXISTS idx_decisions_time  ON decisions(timestamp);

CREATE TABLE IF NOT EXISTS exceptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    skill_id TEXT NOT NULL,
    file_path TEXT NOT NULL,
    expires_at REAL,
    granted_at REAL NOT NULL,
    granted_by TEXT,
    reason TEXT,
    pr_url TEXT
);

CREATE INDEX IF NOT EXISTS idx_exceptions_skill ON exceptions(skill_id);
CREATE INDEX IF NOT EXISTS idx_exceptions_file  ON exceptions(file_path);

INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('version', '1');
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, sql: m001 },
];
