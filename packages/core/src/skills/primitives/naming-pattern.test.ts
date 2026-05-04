import { describe, expect, it } from 'vitest';
import { Database } from '../../schema/database.js';
import { mineNamingPattern } from './naming-pattern.js';

function seedClasses(
  db: Database,
  classes: { name: string; decorators: string[] }[],
): void {
  for (const c of classes) {
    const file = `src/${c.name.toLowerCase()}.ts`;
    db.syncFile(
      file,
      [
        {
          kind: 'class',
          name: c.name,
          qualified_name: `${file}::${c.name}`,
          file_path: file,
          line_start: 1,
          line_end: 10,
          extra: { decorators: c.decorators },
        },
      ],
      [],
    );
  }
}

describe('mineNamingPattern', () => {
  it('proposes the longest shared suffix when 100% of classes share it', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'BookingController', decorators: ['Controller'] },
      { name: 'UsersController', decorators: ['Controller'] },
      { name: 'EventController', decorators: ['Controller'] },
      { name: 'PaymentsController', decorators: ['Controller'] },
      { name: 'TeamController', decorators: ['Controller'] },
    ]);

    const out = mineNamingPattern(db);
    const ctrl = out.find((c) => c.when.decorators_include?.[0] === 'Controller');
    expect(ctrl).toBeDefined();
    expect(ctrl!.must.name_suffix).toBe('Controller');
    expect(ctrl!.evidence.coverage).toBe(1);
    expect(ctrl!.confidence).toBe('high');
    db.close();
  });

  it('drops a candidate when no suffix length 3+ meets threshold', () => {
    const db = new Database(':memory:');
    // Names with no shared 3-char suffix
    seedClasses(db, [
      { name: 'AlphaBob', decorators: ['Foo'] },
      { name: 'BetaCarol', decorators: ['Foo'] },
      { name: 'GammaDan', decorators: ['Foo'] },
      { name: 'DeltaEve', decorators: ['Foo'] },
      { name: 'EpsilonFred', decorators: ['Foo'] },
    ]);

    const out = mineNamingPattern(db);
    expect(out).toEqual([]);
    db.close();
  });

  it('drops groups smaller than minPopulation', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'BookingsController', decorators: ['Controller'] },
      { name: 'UsersController', decorators: ['Controller'] },
    ]);
    const out = mineNamingPattern(db);
    expect(out).toEqual([]);
    db.close();
  });

  it('refuses suffixes shorter than 3 characters', () => {
    const db = new Database(':memory:');
    // All names share suffix "es" but only 2 chars; should not propose
    seedClasses(db, [
      { name: 'Notes', decorators: ['Bar'] },
      { name: 'Routes', decorators: ['Bar'] },
      { name: 'Pipes', decorators: ['Bar'] },
      { name: 'Modes', decorators: ['Bar'] },
      { name: 'Modules', decorators: ['Bar'] },
    ]);
    const out = mineNamingPattern(db);
    expect(out.find((c) => c.when.decorators_include?.[0] === 'Bar')).toBeUndefined();
    db.close();
  });

  it('picks the LONGEST suffix that meets threshold', () => {
    const db = new Database(':memory:');
    // All end in "Service"; 4 of 5 also end in "BaseService"
    seedClasses(db, [
      { name: 'AuthBaseService', decorators: ['Injectable'] },
      { name: 'UserBaseService', decorators: ['Injectable'] },
      { name: 'BillingBaseService', decorators: ['Injectable'] },
      { name: 'PaymentBaseService', decorators: ['Injectable'] },
      { name: 'OneOffService', decorators: ['Injectable'] }, // breaks "BaseService"
    ]);

    const out = mineNamingPattern(db);
    const inj = out.find((c) => c.when.decorators_include?.[0] === 'Injectable');
    expect(inj).toBeDefined();
    // BaseService coverage = 4/5 = 0.8 < 0.95; falls back to Service (5/5 = 1)
    expect(inj!.must.name_suffix).toBe('Service');
    db.close();
  });
});
