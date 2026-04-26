import BetterSqlite3 from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { MIGRATIONS } from './migrations.js';
import type {
  NodeInsert,
  EdgeInsert,
  NodeRow,
  EdgeRow,
  NodeKind,
  EdgeKind,
} from './types.js';

export interface NodeQuery {
  kind?: NodeKind;
  file_path?: string;
}

export interface EdgeQuery {
  kind?: EdgeKind;
  source_qualified?: string;
  target_qualified?: string;
}

export interface DatabaseOptions {
  readonly?: boolean;
}

export class Database {
  private readonly db: Db;

  constructor(dbPath: string, options: DatabaseOptions = {}) {
    const readonly = options.readonly ?? false;
    this.db = new BetterSqlite3(dbPath, { readonly });
    if (!readonly) {
      if (dbPath !== ':memory:') {
        this.db.pragma('journal_mode = WAL');
      }
      this.db.pragma('foreign_keys = ON');
      this.runMigrations();
    }
  }

  private runMigrations(): void {
    const current = this.getSchemaVersion();
    for (const migration of MIGRATIONS) {
      if (migration.version <= current) continue;
      this.db.exec(migration.sql);
    }
  }

  private getSchemaVersion(): number {
    try {
      const row = this.db
        .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
        .get() as { value: string } | undefined;
      return row ? parseInt(row.value, 10) : 0;
    } catch {
      return 0;
    }
  }

  syncFile(filePath: string, nodes: NodeInsert[], edges: EdgeInsert[]): void {
    const deleteNodes = this.db.prepare('DELETE FROM nodes WHERE file_path = ?');
    const deleteEdges = this.db.prepare('DELETE FROM edges WHERE file_path = ?');
    const insertNode = this.db.prepare(`
      INSERT INTO nodes
        (kind, name, qualified_name, file_path, line_start, line_end,
         parent_qualified, extra, file_hash, confidence, updated_at)
      VALUES
        (@kind, @name, @qualified_name, @file_path, @line_start, @line_end,
         @parent_qualified, @extra, @file_hash, @confidence, @updated_at)
      ON CONFLICT(qualified_name) DO UPDATE SET
        kind             = excluded.kind,
        name             = excluded.name,
        file_path        = excluded.file_path,
        line_start       = excluded.line_start,
        line_end         = excluded.line_end,
        parent_qualified = excluded.parent_qualified,
        extra            = excluded.extra,
        file_hash        = excluded.file_hash,
        confidence       = excluded.confidence,
        updated_at       = excluded.updated_at
    `);
    const insertEdge = this.db.prepare(`
      INSERT INTO edges
        (kind, source_qualified, target_qualified, file_path, line,
         confidence, extra, updated_at)
      VALUES
        (@kind, @source_qualified, @target_qualified, @file_path, @line,
         @confidence, @extra, @updated_at)
    `);

    const txn = this.db.transaction(() => {
      deleteNodes.run(filePath);
      deleteEdges.run(filePath);

      const now = Date.now() / 1000;
      for (const n of nodes) {
        insertNode.run({
          kind: n.kind,
          name: n.name,
          qualified_name: n.qualified_name,
          file_path: n.file_path,
          line_start: n.line_start ?? null,
          line_end: n.line_end ?? null,
          parent_qualified: n.parent_qualified ?? null,
          extra: JSON.stringify(n.extra ?? {}),
          file_hash: n.file_hash ?? null,
          confidence: n.confidence ?? 'EXTRACTED',
          updated_at: now,
        });
      }
      for (const e of edges) {
        insertEdge.run({
          kind: e.kind,
          source_qualified: e.source_qualified,
          target_qualified: e.target_qualified,
          file_path: e.file_path,
          line: e.line ?? 0,
          confidence: e.confidence ?? 'EXTRACTED',
          extra: JSON.stringify(e.extra ?? {}),
          updated_at: now,
        });
      }
    });
    txn();
  }

  queryNodes(filter: NodeQuery = {}): NodeRow[] {
    const conditions: string[] = [];
    const params: Record<string, string> = {};
    if (filter.kind !== undefined) {
      conditions.push('kind = @kind');
      params.kind = filter.kind;
    }
    if (filter.file_path !== undefined) {
      conditions.push('file_path = @file_path');
      params.file_path = filter.file_path;
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM nodes ${where}`).all(params) as NodeRow[];
  }

  queryEdges(filter: EdgeQuery = {}): EdgeRow[] {
    const conditions: string[] = [];
    const params: Record<string, string> = {};
    if (filter.kind !== undefined) {
      conditions.push('kind = @kind');
      params.kind = filter.kind;
    }
    if (filter.source_qualified !== undefined) {
      conditions.push('source_qualified = @source_qualified');
      params.source_qualified = filter.source_qualified;
    }
    if (filter.target_qualified !== undefined) {
      conditions.push('target_qualified = @target_qualified');
      params.target_qualified = filter.target_qualified;
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM edges ${where}`).all(params) as EdgeRow[];
  }

  schemaVersion(): number {
    return this.getSchemaVersion();
  }

  getFileHash(filePath: string): string | undefined {
    const row = this.db
      .prepare('SELECT file_hash FROM files WHERE file_path = ?')
      .get(filePath) as { file_hash: string } | undefined;
    return row?.file_hash;
  }

  recordFile(
    filePath: string,
    hash: string,
    status: 'ok' | 'failed' | 'skipped',
    error?: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO files (file_path, file_hash, last_indexed_at, parse_status, parse_error)
         VALUES (@file_path, @file_hash, @last_indexed_at, @parse_status, @parse_error)
         ON CONFLICT(file_path) DO UPDATE SET
           file_hash       = excluded.file_hash,
           last_indexed_at = excluded.last_indexed_at,
           parse_status    = excluded.parse_status,
           parse_error     = excluded.parse_error`,
      )
      .run({
        file_path: filePath,
        file_hash: hash,
        last_indexed_at: Date.now() / 1000,
        parse_status: status,
        parse_error: error ?? null,
      });
  }

  allIndexedFiles(): {
    file_path: string;
    file_hash: string;
    parse_status: string;
    last_indexed_at: number;
  }[] {
    return this.db
      .prepare(
        'SELECT file_path, file_hash, parse_status, last_indexed_at FROM files',
      )
      .all() as {
      file_path: string;
      file_hash: string;
      parse_status: string;
      last_indexed_at: number;
    }[];
  }

  latestSyncTimestamp(): number | null {
    const row = this.db
      .prepare('SELECT MAX(last_indexed_at) AS ts FROM files')
      .get() as { ts: number | null } | undefined;
    return row?.ts ?? null;
  }

  removeFile(filePath: string): void {
    const txn = this.db.transaction(() => {
      this.db.prepare('DELETE FROM files WHERE file_path = ?').run(filePath);
      this.db.prepare('DELETE FROM nodes WHERE file_path = ?').run(filePath);
      this.db.prepare('DELETE FROM edges WHERE file_path = ?').run(filePath);
    });
    txn();
  }

  searchNodesByName(term: string): NodeRow[] {
    const pattern = `%${term.toLowerCase()}%`;
    return this.db
      .prepare(
        `SELECT * FROM nodes
         WHERE LOWER(name) LIKE ? OR LOWER(qualified_name) LIKE ?`,
      )
      .all(pattern, pattern) as NodeRow[];
  }

  getNodeByQualified(qualifiedName: string): NodeRow | undefined {
    return this.db
      .prepare('SELECT * FROM nodes WHERE qualified_name = ?')
      .get(qualifiedName) as NodeRow | undefined;
  }

  close(): void {
    this.db.close();
  }
}
