import { describe, expect, it } from 'vitest';
import { Database } from '@neatcodeai/core';
import { handleFindNode } from './find-node.js';
import type { ServerContext } from '../context.js';

function buildCtx(db: Database): ServerContext {
  return {
    cwd: '/fake',
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    repo: { repoRoot: '/fake', db },
    repoError: null,
  };
}

function seedDb(): Database {
  const db = new Database(':memory:');
  db.syncFile(
    'src/billing.ts',
    [
      {
        kind: 'class',
        name: 'BillingController',
        qualified_name: 'src/billing.ts::BillingController',
        file_path: 'src/billing.ts',
        line_start: 5,
        line_end: 30,
      },
      {
        kind: 'method',
        name: 'refund',
        qualified_name: 'src/billing.ts::BillingController.refund',
        file_path: 'src/billing.ts',
        line_start: 12,
        line_end: 20,
        parent_qualified: 'src/billing.ts::BillingController',
      },
      {
        kind: 'class',
        name: 'BillingService',
        qualified_name: 'src/billing.ts::BillingService',
        file_path: 'src/billing.ts',
        line_start: 35,
        line_end: 80,
      },
      {
        kind: 'method',
        name: 'issueRefund',
        qualified_name: 'src/billing.ts::BillingService.issueRefund',
        file_path: 'src/billing.ts',
        line_start: 40,
        line_end: 55,
        parent_qualified: 'src/billing.ts::BillingService',
      },
    ],
    [],
  );
  db.syncFile(
    'src/orders.ts',
    [
      {
        kind: 'class',
        name: 'BillingService',
        qualified_name: 'src/orders.ts::BillingService',
        file_path: 'src/orders.ts',
        line_start: 1,
        line_end: 10,
      },
    ],
    [],
  );
  return db;
}

function parsePayload(result: { content: unknown[] }) {
  const text = (result.content[0] as { type: 'text'; text: string }).text;
  return JSON.parse(text);
}

describe('find_node handler', () => {
  it('returns exactly one match for a qualified_name lookup', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);

    const result = await handleFindNode(
      { qualified_name: 'src/billing.ts::BillingController.refund' },
      ctx,
    );
    const payload = parsePayload(result);

    expect(payload.matches).toHaveLength(1);
    expect(payload.matches[0]).toMatchObject({
      qualified_name: 'src/billing.ts::BillingController.refund',
      kind: 'method',
      name: 'refund',
      file: 'src/billing.ts',
      line: 12,
      parent_qualified: 'src/billing.ts::BillingController',
    });
    db.close();
  });

  it('returns empty matches for a non-existent qualified_name', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);

    const result = await handleFindNode(
      { qualified_name: 'src/nope.ts::Nothing' },
      ctx,
    );
    const payload = parsePayload(result);

    expect(payload.matches).toEqual([]);
    db.close();
  });

  it('suggests close symbols and a next step when nothing matches exactly', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);

    // Ranked: names starting with the term first, then shorter names.
    const byName = parsePayload(await handleFindNode({ name: 'Billing' }, ctx));
    expect(byName.matches).toEqual([]);
    expect(byName.suggestions.map((s: { qualified_name: string }) => s.qualified_name)).toEqual([
      'src/billing.ts::BillingService',
      'src/orders.ts::BillingService',
      'src/billing.ts::BillingController',
    ]);
    expect(byName.hint).toMatch(/query_graph/);

    // A wrong qualified name still finds the symbol by its last segment.
    const byQualified = parsePayload(await handleFindNode({ qualified_name: 'src/money.ts::refund' }, ctx));
    expect(byQualified.suggestions.map((s: { qualified_name: string }) => s.qualified_name)).toEqual([
      'src/billing.ts::BillingController.refund',
      'src/billing.ts::BillingService.issueRefund',
    ]);

    const none = parsePayload(await handleFindNode({ name: 'zzz' }, ctx));
    expect(none.suggestions).toEqual([]);
    expect(none.hint).toMatch(/query_graph/);

    // Successful lookups stay lean: no suggestions or hint.
    const hit = parsePayload(await handleFindNode({ name: 'refund' }, ctx));
    expect(hit.matches).toHaveLength(1);
    expect(hit.suggestions).toBeUndefined();
    expect(hit.hint).toBeUndefined();
    db.close();
  });

  it('returns name matches and filters out LIKE-style partial matches', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);

    // 'Billing' would LIKE-match BillingController, BillingService (both files),
    // but only nodes whose exact name is 'Billing' should remain — none.
    const partial = await handleFindNode({ name: 'Billing' }, ctx);
    expect(parsePayload(partial).matches).toEqual([]);

    // Exact 'BillingService' should match across both files (2 nodes).
    const exact = await handleFindNode({ name: 'BillingService' }, ctx);
    const payload = parsePayload(exact);
    expect(payload.matches).toHaveLength(2);
    for (const m of payload.matches) {
      expect(m.name).toBe('BillingService');
    }
    db.close();
  });

  it('prefers qualified_name when both name and qualified_name are provided', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);

    // 'BillingService' would yield 2 matches by name alone, but qualified_name
    // narrows to the single src/billing.ts entry.
    const result = await handleFindNode(
      {
        name: 'BillingService',
        qualified_name: 'src/billing.ts::BillingService',
      },
      ctx,
    );
    const payload = parsePayload(result);

    expect(payload.matches).toHaveLength(1);
    expect(payload.matches[0].qualified_name).toBe(
      'src/billing.ts::BillingService',
    );
    expect(payload.matches[0].file).toBe('src/billing.ts');
    db.close();
  });

  it('returns an error when neither name nor qualified_name is provided', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);

    const result = await handleFindNode({}, ctx);
    expect(result.isError).toBe(true);
    db.close();
  });

  it('returns effective_decorators merging class-level + method-level on method matches, class-first', async () => {
    const db = new Database(':memory:');
    db.syncFile(
      'src/bookings.controller.ts',
      [
        {
          kind: 'class',
          name: 'BookingsController',
          qualified_name: 'src/bookings.controller.ts::BookingsController',
          file_path: 'src/bookings.controller.ts',
          line_start: 5,
          line_end: 50,
        },
        {
          kind: 'method',
          name: 'createBooking',
          qualified_name:
            'src/bookings.controller.ts::BookingsController.createBooking',
          file_path: 'src/bookings.controller.ts',
          line_start: 10,
          line_end: 20,
          parent_qualified: 'src/bookings.controller.ts::BookingsController',
        },
      ],
      [
        {
          kind: 'decorated-by',
          source_qualified: 'src/bookings.controller.ts::BookingsController',
          target_qualified: 'PermissionsGuard',
          file_path: 'src/bookings.controller.ts',
          line: 4,
          confidence: 'INFERRED',
          extra: { decorator: 'UseGuards' },
        },
        {
          kind: 'decorated-by',
          source_qualified:
            'src/bookings.controller.ts::BookingsController.createBooking',
          target_qualified: 'OptionalApiAuthGuard',
          file_path: 'src/bookings.controller.ts',
          line: 9,
          confidence: 'INFERRED',
          extra: { decorator: 'UseGuards' },
        },
      ],
    );
    const ctx = buildCtx(db);

    const result = await handleFindNode(
      {
        qualified_name:
          'src/bookings.controller.ts::BookingsController.createBooking',
      },
      ctx,
    );
    const payload = parsePayload(result);

    expect(payload.matches).toHaveLength(1);
    expect(payload.matches[0].effective_decorators).toEqual([
      { decorator: 'UseGuards', target: 'PermissionsGuard', source: 'class' },
      {
        decorator: 'UseGuards',
        target: 'OptionalApiAuthGuard',
        source: 'method',
      },
    ]);
    db.close();
  });

  it('returns effective_decorators with source=class for class matches', async () => {
    const db = new Database(':memory:');
    db.syncFile(
      'src/bookings.controller.ts',
      [
        {
          kind: 'class',
          name: 'BookingsController',
          qualified_name: 'src/bookings.controller.ts::BookingsController',
          file_path: 'src/bookings.controller.ts',
          line_start: 5,
          line_end: 50,
        },
      ],
      [
        {
          kind: 'decorated-by',
          source_qualified: 'src/bookings.controller.ts::BookingsController',
          target_qualified: 'PermissionsGuard',
          file_path: 'src/bookings.controller.ts',
          line: 4,
          confidence: 'INFERRED',
          extra: { decorator: 'UseGuards' },
        },
      ],
    );
    const ctx = buildCtx(db);
    const result = await handleFindNode(
      { qualified_name: 'src/bookings.controller.ts::BookingsController' },
      ctx,
    );
    const payload = parsePayload(result);
    expect(payload.matches[0].effective_decorators).toEqual([
      { decorator: 'UseGuards', target: 'PermissionsGuard', source: 'class' },
    ]);
    db.close();
  });

  it('omits effective_decorators when there are no decorator edges', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);
    const result = await handleFindNode(
      { qualified_name: 'src/billing.ts::BillingController' },
      ctx,
    );
    const payload = parsePayload(result);
    expect(payload.matches[0].effective_decorators).toBeUndefined();
    db.close();
  });

  it('returns an error with the repoError text when repo is missing', async () => {
    const ctx: ServerContext = {
      cwd: '/fake',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      repo: null,
      repoError: 'No index found',
    };

    const result = await handleFindNode(
      { name: 'BillingService' },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { type: 'text'; text: string }).text).toBe(
      'No index found',
    );
  });
});
