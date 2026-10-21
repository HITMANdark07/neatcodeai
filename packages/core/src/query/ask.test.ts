import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../schema/database.js';
import { TypeScriptAdapter } from '../parser/typescript.js';
import { indexRepo } from '../sync/index-repo.js';
import { ask } from './ask.js';

describe('ask', () => {
  let tmpDir: string;
  let db: Database;
  const adapter = new TypeScriptAdapter();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neatcode-ask-'));
    db = new Database(':memory:');
    await mkdir(join(tmpDir, 'src/auth'), { recursive: true });
    await mkdir(join(tmpDir, 'src/billing'), { recursive: true });
    await writeFile(
      join(tmpDir, 'src/auth/auth.service.ts'),
      `import { Injectable } from '@nestjs/common';
import { UserRepository } from '../users/user.repository';
@Injectable()
export class AuthService {
  constructor(private userRepo: UserRepository) {}
  async login() {}
  async logout() {}
}`,
    );
    await writeFile(
      join(tmpDir, 'src/auth/auth.module.ts'),
      `import { Module } from '@nestjs/common';
import { AuthService } from './auth.service';
@Module({ providers: [AuthService] })
export class AuthModule {}`,
    );
    await writeFile(
      join(tmpDir, 'src/billing/billing.service.ts'),
      `export class BillingService {
  refund() {}
}`,
    );
    await indexRepo({ repoRoot: tmpDir, db, adapter });
  });

  afterEach(async () => {
    db.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('finds nodes whose name contains the query term', () => {
    const result = ask(db, 'auth');
    expect(result.terms).toEqual(['auth']);
    const names = result.hits.map((h) => h.node.name);
    expect(names).toContain('AuthService');
    expect(names).toContain('AuthModule');
  });

  it('strips stop-words like "how does" and "work"', () => {
    const result = ask(db, 'how does auth work?');
    expect(result.terms).toEqual(['auth']);
  });

  it('returns no hits when no term matches anything', () => {
    const result = ask(db, 'definitelynotacode');
    expect(result.hits).toEqual([]);
  });

  it('ranks higher when more terms match the same node', () => {
    const result = ask(db, 'auth service');
    const top = result.hits[0]!;
    expect(top.matchedTerms).toEqual(['auth', 'service']);
    // anything matching only one term should score lower
    const oneTermHit = result.hits.find((h) => h.matchedTerms.length === 1);
    if (oneTermHit) {
      expect(top.score).toBeGreaterThan(oneTermHit.score);
    }
  });

  it('expands hits with 1-hop edges and endpoint nodes by default', () => {
    const result = ask(db, 'AuthService');
    const top = result.hits.find((h) => h.node.kind === 'class');
    expect(top).toBeDefined();
    expect(top!.related.edges.length).toBeGreaterThan(0);
    // AuthService has injects:UserRepository and contains:login/logout
    const edgeKinds = top!.related.edges.map((e) => e.kind);
    expect(edgeKinds).toContain('injects');
    expect(edgeKinds).toContain('contains');
  });

  it('skips expansion when expand:false', () => {
    const result = ask(db, 'AuthService', { expand: false });
    expect(result.hits[0]!.related.edges).toEqual([]);
    expect(result.hits[0]!.related.nodes).toEqual([]);
  });

  it('respects the limit option', () => {
    const result = ask(db, 'auth', { limit: 1 });
    expect(result.hits).toHaveLength(1);
  });

  it('returns empty when query has only stop-words', () => {
    const result = ask(db, 'how does it');
    expect(result.terms).toEqual([]);
    expect(result.hits).toEqual([]);
  });
  it('returns just the node, with its edges, when the query is an exact qualified_name', () => {
    // A keyword search for these terms also matches the auth module and file nodes;
    // an exact qualified_name is unambiguous, so only that node comes back.
    const result = ask(db, 'src/auth/auth.service.ts::AuthService');
    expect(result.hits.map((h) => h.node.qualified_name)).toEqual(['src/auth/auth.service.ts::AuthService']);
    const injected = result.hits[0]!.related.edges.find((e) => e.kind === 'injects');
    expect(injected).toBeDefined();
    // Surrounding whitespace is ignored; keyword queries still rank as before.
    expect(ask(db, '  src/auth/auth.service.ts::AuthService ').hits).toHaveLength(1);
    expect(ask(db, 'auth service').hits.length).toBeGreaterThan(1);
  });
});
