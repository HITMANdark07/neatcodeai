import { describe, expect, it } from 'vitest';
import { Database } from '../../schema/database.js';
import { mineFolderNaming } from './folder-naming.js';

function seedFiles(db: Database, paths: string[]): void {
  for (const p of paths) {
    db.syncFile(
      p,
      [
        {
          kind: 'file',
          name: p.split('/').pop()!,
          qualified_name: p,
          file_path: p,
          line_start: 1,
          line_end: 1,
        },
      ],
      [],
    );
  }
}

describe('mineFolderNaming', () => {
  it('proposes a suffix when 100% of files in a folder share it', () => {
    const db = new Database(':memory:');
    seedFiles(db, [
      'src/controllers/user.controller.ts',
      'src/controllers/bookings.controller.ts',
      'src/controllers/event.controller.ts',
      'src/controllers/teams.controller.ts',
      'src/controllers/payment.controller.ts',
    ]);

    const out = mineFolderNaming(db);
    const ctrl = out.find((c) => c.when.folder === 'controllers');
    expect(ctrl).toBeDefined();
    expect(ctrl!.must.file_suffix).toBe('.controller.ts');
    expect(ctrl!.evidence.coverage).toBe(1);
    expect(ctrl!.confidence).toBe('high');
    db.close();
  });

  it('skips uninformative short suffixes like ".ts" via min length', () => {
    const db = new Database(':memory:');
    // All files end in .ts but no longer shared suffix
    seedFiles(db, [
      'src/lib/util.ts',
      'src/lib/parse.ts',
      'src/lib/dump.ts',
      'src/lib/format.ts',
      'src/lib/walk.ts',
    ]);

    const out = mineFolderNaming(db);
    expect(out.find((c) => c.when.folder === 'lib')).toBeUndefined();
    db.close();
  });

  it('groups same-named folders across paths into a single candidate', () => {
    const db = new Database(':memory:');
    seedFiles(db, [
      // 6 controllers across 2 different parent paths, all share .controller.ts
      'apps/api/v1/controllers/user.controller.ts',
      'apps/api/v1/controllers/post.controller.ts',
      'apps/api/v1/controllers/teams.controller.ts',
      'apps/api/v2/controllers/users.controller.ts',
      'apps/api/v2/controllers/booking.controller.ts',
      'apps/api/v2/controllers/event.controller.ts',
    ]);

    const out = mineFolderNaming(db);
    const ctrls = out.filter((c) => c.when.folder === 'controllers');
    expect(ctrls).toHaveLength(1);
    expect(ctrls[0]!.must.file_suffix).toBe('.controller.ts');
    expect(ctrls[0]!.evidence.total_matches).toBe(6);
    db.close();
  });

  it('drops folders smaller than minPopulation', () => {
    const db = new Database(':memory:');
    seedFiles(db, [
      'src/guards/auth.guard.ts',
      'src/guards/roles.guard.ts',
    ]);
    const out = mineFolderNaming(db);
    expect(out.find((c) => c.when.folder === 'guards')).toBeUndefined();
    db.close();
  });

  it('reports outliers as full repo-relative file paths', () => {
    const db = new Database(':memory:');
    seedFiles(db, [
      'apps/web/playwright/booking.e2e.ts',
      'apps/web/playwright/calendar.e2e.ts',
      'apps/web/playwright/event.e2e.ts',
      'apps/web/playwright/team.e2e.ts',
      'apps/web/playwright/user.e2e.ts',
      'apps/web/playwright/payment.e2e.ts',
      'apps/web/playwright/filter-helpers.ts', // outlier
    ]);
    // 6/7 = 0.857; lower threshold so rule still emits and we can inspect outliers
    const out = mineFolderNaming(db, { threshold: 0.85 });
    const ctrl = out.find((c) => c.when.folder === 'playwright');
    expect(ctrl).toBeDefined();
    expect(ctrl!.evidence.outliers).toEqual([
      'apps/web/playwright/filter-helpers.ts',
    ]);
    db.close();
  });

  it('drops candidates below threshold', () => {
    const db = new Database(':memory:');
    seedFiles(db, [
      'src/mixed/a.controller.ts',
      'src/mixed/b.controller.ts',
      'src/mixed/c.service.ts',
      'src/mixed/d.service.ts',
      'src/mixed/e.guard.ts',
    ]);
    const out = mineFolderNaming(db);
    expect(out.find((c) => c.when.folder === 'mixed')).toBeUndefined();
    db.close();
  });

  it('falls back to a path-scoped rule when bare-folder coverage misses', () => {
    const db = new Database(':memory:');
    // Mixed services/ across two subtrees — NestJS API uses .service.ts
    // strictly, webapp uses mixed Class-style names. Bare-folder mining
    // would find no clean rule; path-scoped on apps/api/* should clean up.
    seedFiles(db, [
      'apps/api/v2/auth/services/auth.service.ts',
      'apps/api/v2/booking/services/booking.service.ts',
      'apps/api/v2/event/services/event.service.ts',
      'apps/api/v2/team/services/team.service.ts',
      'apps/api/v2/user/services/user.service.ts',
      'apps/web/feature/services/AuthService.ts',
      'apps/web/feature/services/EventService.tsx',
      'apps/web/feature/services/UserService.ts',
      'apps/web/feature/services/TeamModel.ts',   // outlier
      'apps/web/feature/services/random.helper.ts', // outlier
    ]);
    const out = mineFolderNaming(db);
    const services = out.filter((c) => c.when.folder === 'services');
    expect(services.length).toBeGreaterThan(0);
    const apiRule = services.find((c) => c.when.path_glob === 'apps/api/**');
    expect(apiRule).toBeDefined();
    expect(apiRule!.must.file_suffix).toBe('.service.ts');
    db.close();
  });

  it('rejects whole-filename suffixes from multi-suffix covers', () => {
    const db = new Database(':memory:');
    // 3 .test.ts files plus 2 unique tsx files. A correct multi-suffix
    // would need ".test.ts" + ".test.tsx" but no .test.tsx pattern exists;
    // greedy must NOT fall back to whole filenames like "PlatformWrapper.tsx".
    seedFiles(db, [
      'src/wrappers/a.test.ts',
      'src/wrappers/b.test.ts',
      'src/wrappers/c.test.ts',
      'src/wrappers/PlatformWrapper.tsx',
      'src/wrappers/types.ts',
    ]);
    const out = mineFolderNaming(db);
    const c = out.find((x) => x.when.folder === 'wrappers');
    if (c) {
      const suffixes = Array.isArray(c.must.file_suffix)
        ? c.must.file_suffix
        : [c.must.file_suffix];
      // No suffix should equal a whole filename in the input.
      for (const s of suffixes) {
        expect(s).not.toBe('PlatformWrapper.tsx');
        expect(s).not.toBe('types.ts');
      }
    }
    db.close();
  });

  it('emits a multi-suffix array when one suffix alone misses threshold', () => {
    const db = new Database(':memory:');
    // 4 .test.ts and 1 .test.tsx — neither alone clears 0.95 by itself
    // since each suffix individually covers <95% of the 5 files. Their
    // union covers all 5, so a 2-suffix rule should surface.
    seedFiles(db, [
      'src/__tests__/a.test.ts',
      'src/__tests__/b.test.ts',
      'src/__tests__/c.test.ts',
      'src/__tests__/d.test.ts',
      'src/__tests__/e.test.tsx',
    ]);
    const out = mineFolderNaming(db);
    const c = out.find((x) => x.when.folder === '__tests__');
    expect(c).toBeDefined();
    expect(Array.isArray(c!.must.file_suffix)).toBe(true);
    const arr = c!.must.file_suffix as string[];
    expect(arr.length).toBe(2);
    expect(arr).toContain('.test.ts');
    expect(arr).toContain('.test.tsx');
    db.close();
  });
});
