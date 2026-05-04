import { describe, expect, it } from 'vitest';
import { Database } from '../../schema/database.js';
import { mineDecoratorRequired } from './decorator-required.js';

function seedClasses(
  db: Database,
  classes: { name: string; decorators: string[] }[],
): void {
  // Each class lives in its own file for unique qualified_names.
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

describe('mineDecoratorRequired', () => {
  it('proposes a rule when 100% of @A classes also have @B (>= min population)', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'AController', decorators: ['Controller', 'UseGuards'] },
      { name: 'BController', decorators: ['Controller', 'UseGuards'] },
      { name: 'CController', decorators: ['Controller', 'UseGuards'] },
      { name: 'DController', decorators: ['Controller', 'UseGuards'] },
      { name: 'EController', decorators: ['Controller', 'UseGuards'] },
    ]);

    const out = mineDecoratorRequired(db);
    const ctrlGuard = out.find(
      (c) => c.must.decorator === 'UseGuards' && c.when.decorators_include?.[0] === 'Controller',
    );
    expect(ctrlGuard).toBeDefined();
    expect(ctrlGuard!.evidence.coverage).toBe(1);
    expect(ctrlGuard!.evidence.observed_in).toBe(5);
    expect(ctrlGuard!.evidence.total_matches).toBe(5);
    expect(ctrlGuard!.confidence).toBe('high');
    db.close();
  });

  it('drops candidates below the coverage threshold', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'AController', decorators: ['Controller', 'UseGuards'] },
      { name: 'BController', decorators: ['Controller', 'UseGuards'] },
      { name: 'CController', decorators: ['Controller', 'UseGuards'] },
      { name: 'DController', decorators: ['Controller'] }, // missing UseGuards
      { name: 'EController', decorators: ['Controller'] }, // missing UseGuards
    ]);

    const out = mineDecoratorRequired(db);
    // 3/5 = 0.6, below default 0.95 threshold
    expect(
      out.find((c) => c.must.decorator === 'UseGuards'),
    ).toBeUndefined();
    db.close();
  });

  it('drops groups smaller than min population', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'AController', decorators: ['Controller', 'UseGuards'] },
      { name: 'BController', decorators: ['Controller', 'UseGuards'] },
    ]);

    const out = mineDecoratorRequired(db);
    expect(out).toEqual([]);
    db.close();
  });

  it('reports outliers (qualified_names of violators) when coverage < 1', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'AController', decorators: ['Controller', 'UseGuards'] },
      { name: 'BController', decorators: ['Controller', 'UseGuards'] },
      { name: 'CController', decorators: ['Controller', 'UseGuards'] },
      { name: 'DController', decorators: ['Controller', 'UseGuards'] },
      { name: 'EController', decorators: ['Controller', 'UseGuards'] },
      { name: 'FController', decorators: ['Controller', 'UseGuards'] },
      { name: 'GController', decorators: ['Controller', 'UseGuards'] },
      { name: 'HController', decorators: ['Controller', 'UseGuards'] },
      { name: 'IController', decorators: ['Controller', 'UseGuards'] },
      { name: 'OddOne', decorators: ['Controller'] }, // missing UseGuards
    ]);

    const out = mineDecoratorRequired(db, { threshold: 0.85 });
    const ctrlGuard = out.find((c) => c.must.decorator === 'UseGuards');
    expect(ctrlGuard).toBeDefined();
    expect(ctrlGuard!.evidence.outliers).toContain('src/oddone.ts::OddOne');
    expect(ctrlGuard!.evidence.outliers!.length).toBe(1);
    db.close();
  });

  it('caps outliers at 5', () => {
    const db = new Database(':memory:');
    const classes: { name: string; decorators: string[] }[] = [];
    // 95 controllers WITH UseGuards
    for (let i = 0; i < 95; i++) {
      classes.push({ name: `Have${i}Controller`, decorators: ['Controller', 'UseGuards'] });
    }
    // 5 controllers WITHOUT (5/100 = 5%, coverage 0.95 — at threshold)
    for (let i = 0; i < 5; i++) {
      classes.push({ name: `Miss${i}Controller`, decorators: ['Controller'] });
    }
    seedClasses(db, classes);

    const out = mineDecoratorRequired(db, { threshold: 0.95 });
    const ctrlGuard = out.find((c) => c.must.decorator === 'UseGuards');
    expect(ctrlGuard).toBeDefined();
    expect(ctrlGuard!.evidence.outliers!.length).toBe(5);
    db.close();
  });

  it('omits outliers field when there are none (coverage = 1)', () => {
    const db = new Database(':memory:');
    seedClasses(
      db,
      Array.from({ length: 5 }, (_, i) => ({
        name: `C${i}`,
        decorators: ['Controller', 'UseGuards'],
      })),
    );
    const out = mineDecoratorRequired(db);
    const ctrlGuard = out.find((c) => c.must.decorator === 'UseGuards');
    expect(ctrlGuard).toBeDefined();
    expect(ctrlGuard!.evidence.outliers).toBeUndefined();
    db.close();
  });

  it('accepts custom threshold and minPopulation', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'A', decorators: ['Foo', 'Bar'] },
      { name: 'B', decorators: ['Foo', 'Bar'] },
      { name: 'C', decorators: ['Foo'] },
    ]);
    // 2/3 = 0.667
    const out = mineDecoratorRequired(db, { threshold: 0.6, minPopulation: 3 });
    const foundBar = out.find(
      (c) => c.must.decorator === 'Bar' && c.when.decorators_include?.[0] === 'Foo',
    );
    expect(foundBar).toBeDefined();
    expect(foundBar!.evidence.coverage).toBeCloseTo(0.667, 2);
    db.close();
  });

  it('does not propose a self-reference (A->A)', () => {
    const db = new Database(':memory:');
    seedClasses(
      db,
      Array.from({ length: 5 }, (_, i) => ({
        name: `C${i}`,
        decorators: ['Controller'],
      })),
    );
    const out = mineDecoratorRequired(db);
    expect(out.find((c) => c.must.decorator === 'Controller')).toBeUndefined();
    db.close();
  });
});
