import { describe, expect, it } from 'vitest';
import { Database } from '../../schema/database.js';
import { mineAnnotationForbidden } from './annotation-forbidden.js';

function seedClasses(
  db: Database,
  classes: { name: string; decorators: string[] }[],
): void {
  for (const c of classes) {
    const file = `src/${c.name.toLowerCase()}.ts`;
    db.syncFile(file, [
      {
        kind: 'class',
        name: c.name,
        qualified_name: `${file}::${c.name}`,
        file_path: file,
        line_start: 1,
        line_end: 10,
        extra: { decorators: c.decorators },
      },
    ], []);
  }
}

describe('mineAnnotationForbidden', () => {
  it('proposes a rule when @A classes never carry @B (in the universe of @B existing)', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'AController', decorators: ['Controller'] },
      { name: 'BController', decorators: ['Controller'] },
      { name: 'CController', decorators: ['Controller'] },
      { name: 'DController', decorators: ['Controller'] },
      { name: 'EController', decorators: ['Controller'] },
      // @Deprecated exists in the repo but never on a Controller — that's the signal.
      { name: 'OldThing', decorators: ['Deprecated'] },
      { name: 'OldOther', decorators: ['Deprecated'] },
      { name: 'OldThird', decorators: ['Deprecated'] },
      { name: 'OldFourth', decorators: ['Deprecated'] },
      { name: 'OldFifth', decorators: ['Deprecated'] },
    ]);
    const out = mineAnnotationForbidden(db);
    const ctrlNotDeprecated = out.find(
      (c) => c.must.annotation_absent === 'Deprecated' && c.when.decorators_include?.[0] === 'Controller',
    );
    expect(ctrlNotDeprecated).toBeDefined();
    expect(ctrlNotDeprecated!.evidence.coverage).toBe(1);
    expect(ctrlNotDeprecated!.evidence.observed_in).toBe(5);
    expect(ctrlNotDeprecated!.confidence).toBe('high');
    db.close();
  });

  it('drops candidates whose absence-coverage is below threshold', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'A', decorators: ['Controller'] },
      { name: 'B', decorators: ['Controller'] },
      { name: 'C', decorators: ['Controller', 'Deprecated'] }, // 1/5 carry Deprecated
      { name: 'D', decorators: ['Controller', 'Deprecated'] }, // 2/5
      { name: 'E', decorators: ['Controller'] },
      { name: 'X', decorators: ['Deprecated'] },
    ]);
    const out = mineAnnotationForbidden(db);
    // 3/5 = 0.6 absence-coverage → below 0.95 threshold
    expect(out.find((c) => c.must.annotation_absent === 'Deprecated')).toBeUndefined();
    db.close();
  });

  it('drops anchor groups smaller than min population', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'A', decorators: ['Controller'] },
      { name: 'B', decorators: ['Controller'] },
      { name: 'X', decorators: ['Deprecated'] },
    ]);
    expect(mineAnnotationForbidden(db)).toEqual([]);
    db.close();
  });

  it('skips candidate decorators that do not appear anywhere in the repo', () => {
    // 5 controllers, no Deprecated decorator anywhere. Mining shouldn't propose
    // "controllers must not have @Deprecated" because @Deprecated doesn't exist;
    // there's no real signal — would be noise.
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'A', decorators: ['Controller'] },
      { name: 'B', decorators: ['Controller'] },
      { name: 'C', decorators: ['Controller'] },
      { name: 'D', decorators: ['Controller'] },
      { name: 'E', decorators: ['Controller'] },
    ]);
    const out = mineAnnotationForbidden(db);
    expect(out.find((c) => c.must.annotation_absent === 'Deprecated')).toBeUndefined();
    db.close();
  });

  it('reports outliers when a few @A classes do carry the forbidden decorator', () => {
    const db = new Database(':memory:');
    const classes: { name: string; decorators: string[] }[] = [];
    for (let i = 0; i < 19; i++) classes.push({ name: `Pure${i}`, decorators: ['Controller'] });
    classes.push({ name: 'Tainted', decorators: ['Controller', 'Deprecated'] });
    classes.push({ name: 'Old1', decorators: ['Deprecated'] });
    seedClasses(db, classes);
    const out = mineAnnotationForbidden(db, { threshold: 0.9 });
    const r = out.find((c) => c.must.annotation_absent === 'Deprecated');
    expect(r).toBeDefined();
    expect(r!.evidence.outliers).toContain('src/tainted.ts::Tainted');
    db.close();
  });

  it('skips self-rule (anchor == candidate)', () => {
    const db = new Database(':memory:');
    seedClasses(db, [
      { name: 'A', decorators: ['Controller'] },
      { name: 'B', decorators: ['Controller'] },
      { name: 'C', decorators: ['Controller'] },
      { name: 'D', decorators: ['Controller'] },
      { name: 'E', decorators: ['Controller'] },
    ]);
    const out = mineAnnotationForbidden(db);
    expect(out.find((c) => c.must.annotation_absent === 'Controller')).toBeUndefined();
    db.close();
  });
});
