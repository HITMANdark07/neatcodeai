import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from '../schema/database.js';
import { deriveWithAgent } from './derive-agent.js';

const VALID_ARRAY = JSON.stringify([
  {
    id: 'decorator-required:Controller->UseGuards',
    primitive: 'decorator-required',
    description: 'Controllers should have UseGuards',
    when: { kind: 'class', decorators_include: ['Controller'] },
    must: { decorator: 'UseGuards' },
    evidence: { observed_in: 5, total_matches: 5, coverage: 1 },
    confidence: 'high',
  },
  {
    id: 'naming-pattern:Module->suffix:Module',
    primitive: 'naming-pattern',
    description: 'Module classes end in Module',
    when: { kind: 'class', decorators_include: ['Module'] },
    must: { name_suffix: 'Module' },
    evidence: { observed_in: 8, total_matches: 8, coverage: 1 },
    confidence: 'medium',
  },
]);

function mockResponse(text: string): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ content: [{ type: 'text', text }] }), { status: 200 })) as typeof fetch;
}

function seedClass(db: Database, file: string, name: string, decorators: string[]): void {
  db.syncFile(file, [
    { kind: 'class', name, qualified_name: `${file}::${name}`, file_path: file,
      line_start: 1, line_end: 5, extra: { decorators } },
  ], []);
}

describe('deriveWithAgent', () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(':memory:');
    seedClass(db, 'a.ts', 'AController', ['Controller', 'UseGuards']);
    seedClass(db, 'b.ts', 'BController', ['Controller', 'UseGuards']);
    seedClass(db, 'c.ts', 'CModule', ['Module']);
  });
  afterEach(() => { db.close(); });

  it('returns parsed + schema-validated candidates from a JSON array LLM response', async () => {
    const r = await deriveWithAgent(db, {
      apiKey: 'k',
      fetchImpl: mockResponse(VALID_ARRAY),
    });
    expect(r.source).toBe('llm');
    expect(r.candidates).toHaveLength(2);
    expect(r.candidates[0]?.primitive).toBe('decorator-required');
    expect(r.candidates[1]?.primitive).toBe('naming-pattern');
  });

  it('forces confidence:low on every LLM-derived candidate (overrides whatever LLM returned)', async () => {
    const r = await deriveWithAgent(db, {
      apiKey: 'k',
      fetchImpl: mockResponse(VALID_ARRAY),
    });
    for (const c of r.candidates) expect(c.confidence).toBe('low');
  });

  it('strips code-fence wrapping before parsing', async () => {
    const r = await deriveWithAgent(db, {
      apiKey: 'k',
      fetchImpl: mockResponse('```json\n' + VALID_ARRAY + '\n```'),
    });
    expect(r.candidates).toHaveLength(2);
  });

  it('returns empty array on malformed JSON (no throw)', async () => {
    const r = await deriveWithAgent(db, {
      apiKey: 'k',
      fetchImpl: mockResponse('not json at all'),
    });
    expect(r.candidates).toEqual([]);
    expect(r.source).toBe('llm');
  });

  it('returns empty array when LLM emits an object instead of an array', async () => {
    const r = await deriveWithAgent(db, {
      apiKey: 'k',
      fetchImpl: mockResponse('{"primitive":"decorator-required"}'),
    });
    expect(r.candidates).toEqual([]);
  });

  it('keeps valid items and drops invalid ones from a mixed array', async () => {
    const mixed = JSON.stringify([
      JSON.parse(VALID_ARRAY)[0],
      { primitive: 'made-up-primitive' },
      JSON.parse(VALID_ARRAY)[1],
    ]);
    const r = await deriveWithAgent(db, {
      apiKey: 'k',
      fetchImpl: mockResponse(mixed),
    });
    expect(r.candidates).toHaveLength(2);
  });

  it('caps to maxCandidates', async () => {
    const big = JSON.stringify(
      Array.from({ length: 50 }, (_, i) => ({
        id: `naming-pattern:X${i}->suffix:X${i}`,
        primitive: 'naming-pattern',
        description: 'd',
        when: { kind: 'class', decorators_include: [`X${i}`] },
        must: { name_suffix: `X${i}` },
        evidence: { observed_in: 5, total_matches: 5, coverage: 1 },
        confidence: 'low',
      })),
    );
    const r = await deriveWithAgent(db, {
      apiKey: 'k',
      fetchImpl: mockResponse(big),
      maxCandidates: 10,
    });
    expect(r.candidates).toHaveLength(10);
  });

  it('returns source=error when no API key is provided', async () => {
    const original = process.env['ANTHROPIC_API_KEY'];
    delete process.env['ANTHROPIC_API_KEY'];
    const r = await deriveWithAgent(db, {});
    expect(r.candidates).toEqual([]);
    expect(r.source).toBe('error');
    if (original !== undefined) process.env['ANTHROPIC_API_KEY'] = original;
  });

  it('returns source=error on HTTP failure', async () => {
    const r = await deriveWithAgent(db, {
      apiKey: 'k',
      fetchImpl: (async () => new Response('boom', { status: 500 })) as typeof fetch,
    });
    expect(r.candidates).toEqual([]);
    expect(r.source).toBe('error');
  });
});
