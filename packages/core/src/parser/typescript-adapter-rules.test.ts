/**
 * Tests for the rule-engine integration surface added in v0.1.1:
 *
 *   - getAnnotations(node)
 *   - getAnnotationArgs(node)
 *   - parseSource(content, virtualPath)
 *
 * These methods exist so the rule engine can ask about node annotations
 * without parsing `extra` JSON itself (LOCK 3 — language-neutral rule
 * engine), and so validate_diff can parse unsaved file content without
 * touching disk (LOCK 2 — internal GraphDiff).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../schema/database.js';
import { TypeScriptAdapter } from './typescript.js';
import { indexRepo } from '../sync/index-repo.js';
import type { NodeRow } from '../schema/types.js';

describe('TypeScriptAdapter — rule-engine integration', () => {
  describe('getAnnotations', () => {
    const adapter = new TypeScriptAdapter();

    function makeNode(extra: unknown): NodeRow {
      return {
        id: 1,
        kind: 'class',
        name: 'X',
        qualified_name: 'src/x.ts::X',
        file_path: 'src/x.ts',
        line_start: 1,
        line_end: 5,
        parent_qualified: null,
        extra: JSON.stringify(extra),
        file_hash: null,
        confidence: 'EXTRACTED',
        centrality_score: 0,
        updated_at: 0,
      };
    }

    it('returns the decorator-name list for a class with @Controller @ApiTags', () => {
      const node = makeNode({ decorators: ['Controller', 'ApiTags'] });
      expect(adapter.getAnnotations(node)).toEqual(['Controller', 'ApiTags']);
    });

    it('returns [] for a class with no decorators', () => {
      const node = makeNode({});
      expect(adapter.getAnnotations(node)).toEqual([]);
    });

    it('returns [] for malformed extra JSON', () => {
      const node = makeNode({}) as NodeRow;
      const broken: NodeRow = { ...node, extra: 'not json' };
      expect(adapter.getAnnotations(broken)).toEqual([]);
    });

    it('filters out non-string entries defensively', () => {
      const node = makeNode({ decorators: ['Controller', 42, null, 'ApiTags'] });
      expect(adapter.getAnnotations(node)).toEqual(['Controller', 'ApiTags']);
    });

    it('returns [] when extra.decorators is not an array', () => {
      const node = makeNode({ decorators: 'Controller' });
      expect(adapter.getAnnotations(node)).toEqual([]);
    });
  });

  describe('getAnnotationArgs', () => {
    const adapter = new TypeScriptAdapter();

    function makeNode(extra: unknown): NodeRow {
      return {
        id: 1,
        kind: 'method',
        name: 'getBooking',
        qualified_name: 'src/x.ts::X.getBooking',
        file_path: 'src/x.ts',
        line_start: 1,
        line_end: 5,
        parent_qualified: 'src/x.ts::X',
        extra: JSON.stringify(extra),
        file_hash: null,
        confidence: 'EXTRACTED',
        centrality_score: 0,
        updated_at: 0,
      };
    }

    it('returns the structured decorator args list', () => {
      const node = makeNode({
        decorators: ['Get', 'Throttle'],
        decorator_args: [
          { name: 'Get', args: ["'/booking'"] },
          { name: 'Throttle', args: ['{ ttl: 60_000 }'] },
        ],
      });
      expect(adapter.getAnnotationArgs(node)).toEqual([
        { name: 'Get', args: ["'/booking'"] },
        { name: 'Throttle', args: ['{ ttl: 60_000 }'] },
      ]);
    });

    it('returns [] when extra has no decorator_args field', () => {
      const node = makeNode({ decorators: ['Get'] });
      expect(adapter.getAnnotationArgs(node)).toEqual([]);
    });

    it('returns [] for malformed extra JSON', () => {
      const broken: NodeRow = { ...makeNode({}), extra: '<<<' };
      expect(adapter.getAnnotationArgs(broken)).toEqual([]);
    });

    it('drops malformed entries without crashing', () => {
      const node = makeNode({
        decorator_args: [
          { name: 'Get', args: ["'/booking'"] },
          { not: 'valid' },
          null,
          { name: 42, args: [] },
          { name: 'Throttle', args: 'not-array' },
        ],
      });
      expect(adapter.getAnnotationArgs(node)).toEqual([
        { name: 'Get', args: ["'/booking'"] },
      ]);
    });
  });

  describe('parseSource', () => {
    let tmpDir: string;
    let db: Database;

    beforeEach(async () => {
      tmpDir = await mkdtemp(join(tmpdir(), 'neetcode-parsesource-'));
      db = new Database(':memory:');
    });
    afterEach(async () => {
      db.close();
      await rm(tmpDir, { recursive: true, force: true });
    });

    async function seed(files: Record<string, string>): Promise<void> {
      for (const [rel, content] of Object.entries(files)) {
        const full = join(tmpDir, rel);
        await mkdir(join(full, '..'), { recursive: true });
        await writeFile(full, content);
      }
    }

    it('produces the same nodes/edges as on-disk parse for identical content', async () => {
      const content = `import { Controller, Get } from '@nestjs/common';

@Controller('/users')
export class UsersController {
  @Get('/:id')
  getUser(id: string): string { return id; }
}
`;
      await seed({ 'src/users.controller.ts': content });
      await indexRepo({ repoRoot: tmpDir, db, adapter: new TypeScriptAdapter() });

      const onDiskNodes = db.queryNodes({ file_path: 'src/users.controller.ts' });
      const onDiskEdges = db
        .queryEdges()
        .filter((e) => e.file_path === 'src/users.controller.ts');

      // Now parseSource on a fresh adapter with the same content.
      const fresh = new TypeScriptAdapter();
      const result = fresh.parseSource(content, 'src/users.controller.ts');

      expect(result.failed).not.toBe(true);

      // Compare node shapes (ignoring DB-only fields like id/updated_at).
      const diskShapes = onDiskNodes
        .map((n) => ({
          kind: n.kind,
          name: n.name,
          qualified_name: n.qualified_name,
        }))
        .sort((a, b) => a.qualified_name.localeCompare(b.qualified_name));
      const parsedShapes = result.nodes
        .map((n) => ({
          kind: n.kind,
          name: n.name,
          qualified_name: n.qualified_name,
        }))
        .sort((a, b) => a.qualified_name.localeCompare(b.qualified_name));
      expect(parsedShapes).toEqual(diskShapes);

      // Edge kinds should match (set semantics, ignoring line numbers).
      const diskEdgeKeys = onDiskEdges
        .map((e) => `${e.kind}|${e.source_qualified}->${e.target_qualified}`)
        .sort();
      const parsedEdgeKeys = result.edges
        .map((e) => `${e.kind}|${e.source_qualified}->${e.target_qualified}`)
        .sort();
      expect(parsedEdgeKeys).toEqual(diskEdgeKeys);
    });

    it('does not pollute results when called twice on the same virtualPath', () => {
      const fresh = new TypeScriptAdapter();
      const content = `export class Foo {
  bar() {}
}
`;
      const first = fresh.parseSource(content, 'src/foo.ts');
      const second = fresh.parseSource(content, 'src/foo.ts');

      // Both calls must return identical, deduplicated results — no
      // doubled nodes or stale state from the first pass.
      expect(first.nodes.length).toBe(second.nodes.length);
      expect(first.edges.length).toBe(second.edges.length);

      const firstNames = first.nodes.map((n) => n.qualified_name).sort();
      const secondNames = second.nodes.map((n) => n.qualified_name).sort();
      expect(firstNames).toEqual(secondNames);
    });

    it('reflects new content on a subsequent call (no virtual leak)', () => {
      const fresh = new TypeScriptAdapter();

      const v1 = `export class Foo {
  bar() {}
}
`;
      const v2 = `export class Foo {
  bar() {}
  baz() {}
}
`;

      const first = fresh.parseSource(v1, 'src/foo.ts');
      const second = fresh.parseSource(v2, 'src/foo.ts');

      const firstMethods = first.nodes
        .filter((n) => n.kind === 'method')
        .map((n) => n.name)
        .sort();
      const secondMethods = second.nodes
        .filter((n) => n.kind === 'method')
        .map((n) => n.name)
        .sort();

      expect(firstMethods).toEqual(['bar']);
      expect(secondMethods).toEqual(['bar', 'baz']);
    });

    it('throws a descriptive error when given a non-TS path', () => {
      const fresh = new TypeScriptAdapter();
      expect(() => fresh.parseSource('print("hi")', 'src/foo.py')).toThrow(
        /TypeScriptAdapter|matches|src\/foo\.py/,
      );
    });

    it('refreshes from disk after parseSource (next on-disk parse sees disk content)', async () => {
      const onDisk = `export class Foo {
  bar() {}
}
`;
      const virtualOverride = `export class Foo {
  bar() {}
  baz() {}
}
`;
      await seed({ 'src/foo.ts': onDisk });
      const fullPath = join(tmpDir, 'src/foo.ts');

      const fresh = new TypeScriptAdapter();
      // Use the absolute path so the project keys it consistently.
      fresh.parseSource(virtualOverride, fullPath);

      // Now do an on-disk parse — should see the original (1 method).
      const onDiskParsed = fresh.parse(fullPath, onDisk, tmpDir);
      const methods = onDiskParsed.nodes
        .filter((n) => n.kind === 'method')
        .map((n) => n.name);
      expect(methods).toEqual(['bar']);
    });
  });
});
