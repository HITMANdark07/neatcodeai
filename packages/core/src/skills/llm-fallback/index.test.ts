import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { proposeViaLlm, isOptedIn } from './index.js';

function mockResponse(text: string): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ content: [{ type: 'text', text }] }), { status: 200 })) as typeof fetch;
}
function mockError(status = 500): typeof fetch {
  return (async () => new Response('boom', { status })) as typeof fetch;
}

const VALID_CANDIDATE_JSON = JSON.stringify({
  id: 'decorator-required:Controller->UseGuards',
  primitive: 'decorator-required',
  description: 'Controllers should have UseGuards',
  when: { kind: 'class', decorators_include: ['Controller'] },
  must: { decorator: 'UseGuards' },
  evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
  confidence: 'low',
});

describe('proposeViaLlm', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'neetcode-llm-'));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('returns valid candidate on schema-conforming LLM output', async () => {
    const r = await proposeViaLlm('every controller must have @UseGuards', {
      repoRoot: tmp,
      apiKey: 'test-key',
      fetchImpl: mockResponse(VALID_CANDIDATE_JSON),
    });
    expect(r.candidate).not.toBeNull();
    expect(r.candidate?.primitive).toBe('decorator-required');
    expect(r.source).toBe('llm');
  });

  it('returns null when LLM emits the literal "null" answer', async () => {
    const r = await proposeViaLlm('some unstructurable thing', {
      repoRoot: tmp,
      apiKey: 'test-key',
      fetchImpl: mockResponse('null'),
    });
    expect(r.candidate).toBeNull();
  });

  it('returns null and source=invalid for malformed JSON', async () => {
    const r = await proposeViaLlm('test', {
      repoRoot: tmp,
      apiKey: 'test-key',
      fetchImpl: mockResponse('this is not json'),
    });
    expect(r.candidate).toBeNull();
    expect(r.source).toBe('invalid');
  });

  it('returns null and source=invalid for schema-invalid JSON', async () => {
    const r = await proposeViaLlm('test', {
      repoRoot: tmp,
      apiKey: 'test-key',
      fetchImpl: mockResponse('{"primitive":"made-up","id":"x","description":"x","when":{},"must":{},"evidence":{"observed_in":0,"total_matches":0,"coverage":0},"confidence":"low"}'),
    });
    expect(r.candidate).toBeNull();
    expect(r.source).toBe('invalid');
  });

  it('strips code fences before parsing', async () => {
    const r = await proposeViaLlm('test', {
      repoRoot: tmp,
      apiKey: 'test-key',
      fetchImpl: mockResponse('```json\n' + VALID_CANDIDATE_JSON + '\n```'),
    });
    expect(r.candidate).not.toBeNull();
  });

  it('serves cache hit on second call without HTTP', async () => {
    let httpCalls = 0;
    const wrapped: typeof fetch = async () => {
      httpCalls++;
      return new Response(JSON.stringify({ content: [{ type: 'text', text: VALID_CANDIDATE_JSON }] }), { status: 200 });
    };
    await proposeViaLlm('cache-test-prompt', { repoRoot: tmp, apiKey: 'k', fetchImpl: wrapped });
    const r2 = await proposeViaLlm('cache-test-prompt', { repoRoot: tmp, apiKey: 'k', fetchImpl: wrapped });
    expect(httpCalls).toBe(1);
    expect(r2.source).toBe('cache');
    expect(r2.candidate?.id).toBe('decorator-required:Controller->UseGuards');
  });

  it('caches null answers too — second call hits cache', async () => {
    let httpCalls = 0;
    const wrapped: typeof fetch = async () => {
      httpCalls++;
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'null' }] }), { status: 200 });
    };
    await proposeViaLlm('null-prompt', { repoRoot: tmp, apiKey: 'k', fetchImpl: wrapped });
    const r2 = await proposeViaLlm('null-prompt', { repoRoot: tmp, apiKey: 'k', fetchImpl: wrapped });
    expect(httpCalls).toBe(1);
    expect(r2.candidate).toBeNull();
    expect(r2.source).toBe('cache');
  });

  it('returns source=error and null on HTTP failure', async () => {
    const r = await proposeViaLlm('x', {
      repoRoot: tmp,
      apiKey: 'k',
      fetchImpl: mockError(500),
    });
    expect(r.candidate).toBeNull();
    expect(r.source).toBe('error');
  });

  it('returns source=error and null when no API key is provided', async () => {
    const r = await proposeViaLlm('x', { repoRoot: tmp });
    expect(r.candidate).toBeNull();
    expect(r.source).toBe('error');
  });

  it('writes telemetry rows to .neetcode/llm-fallback.log', async () => {
    await proposeViaLlm('telemetry-prompt', {
      repoRoot: tmp,
      apiKey: 'k',
      fetchImpl: mockResponse(VALID_CANDIDATE_JSON),
    });
    const logPath = join(tmp, '.neetcode', 'llm-fallback.log');
    expect(existsSync(logPath)).toBe(true);
    const log = readFileSync(logPath, 'utf8');
    expect(log).toContain('"source":"llm"');
    expect(log).toContain('"schema_valid":true');
    expect(log).not.toContain('telemetry-prompt'); // raw prompt should NOT appear
  });

  it('telemetry log records prompt hash, never the raw prompt', async () => {
    await proposeViaLlm('SECRET PROMPT 12345', {
      repoRoot: tmp,
      apiKey: 'k',
      fetchImpl: mockResponse(VALID_CANDIDATE_JSON),
    });
    const log = readFileSync(join(tmp, '.neetcode', 'llm-fallback.log'), 'utf8');
    expect(log).not.toContain('SECRET PROMPT');
    // Hash should be 64 hex chars
    expect(log).toMatch(/"prompt_hash":"[a-f0-9]{64}"/);
  });

  it('skipCacheRead bypasses cache (forces a live call)', async () => {
    let httpCalls = 0;
    const wrapped: typeof fetch = async () => {
      httpCalls++;
      return new Response(JSON.stringify({ content: [{ type: 'text', text: VALID_CANDIDATE_JSON }] }), { status: 200 });
    };
    await proposeViaLlm('p', { repoRoot: tmp, apiKey: 'k', fetchImpl: wrapped });
    await proposeViaLlm('p', { repoRoot: tmp, apiKey: 'k', fetchImpl: wrapped, skipCacheRead: true });
    expect(httpCalls).toBe(2);
  });
});

describe('isOptedIn', () => {
  it('honors NEETCODE_LLM_FALLBACK=1', () => {
    expect(isOptedIn({ NEETCODE_LLM_FALLBACK: '1' })).toBe(true);
    expect(isOptedIn({ NEETCODE_LLM_FALLBACK: 'true' })).toBe(true);
  });

  it('rejects everything else (including "0", "yes", undefined)', () => {
    expect(isOptedIn({ NEETCODE_LLM_FALLBACK: '0' })).toBe(false);
    expect(isOptedIn({ NEETCODE_LLM_FALLBACK: 'yes' })).toBe(false);
    expect(isOptedIn({})).toBe(false);
  });
});
