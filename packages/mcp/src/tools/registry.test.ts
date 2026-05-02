import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { registerAll } from './registry.js';
import type { ServerContext } from '../context.js';
import type { ToolDefinition } from './types.js';
import { jsonResult, errorResult } from './types.js';

interface CapturedLog {
  level: 'info' | 'warn' | 'error';
  msg: string;
  fields?: Record<string, unknown>;
}

function buildCtx(): { ctx: ServerContext; logs: CapturedLog[] } {
  const logs: CapturedLog[] = [];
  const push = (level: CapturedLog['level']) => (msg: string, fields?: Record<string, unknown>) => {
    logs.push({ level, msg, ...(fields ? { fields } : {}) });
  };
  const ctx: ServerContext = {
    cwd: '/tmp',
    log: { info: push('info'), warn: push('warn'), error: push('error') },
    repo: null,
    repoError: null,
  };
  return { ctx, logs };
}

interface FakeRegistration {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<{ content: unknown[]; isError?: boolean }>;
}

function buildFakeServer(): { server: { registerTool: typeof registerTool }; calls: FakeRegistration[] } {
  const calls: FakeRegistration[] = [];
  const registerTool = (
    name: string,
    _meta: unknown,
    handler: (args: Record<string, unknown>) => Promise<{ content: unknown[]; isError?: boolean }>,
  ) => {
    calls.push({ name, handler });
  };
  return { server: { registerTool } as unknown as { server: never } as never, calls } as unknown as {
    server: { registerTool: typeof registerTool };
    calls: FakeRegistration[];
  };
}

describe('registerAll: invocation logging', () => {
  it('emits "tool invoked" + "tool completed" on a successful call', async () => {
    const { ctx, logs } = buildCtx();
    const fake = buildFakeServer();
    const okTool: ToolDefinition = {
      name: 'fake_ok',
      description: 'd',
      inputSchema: { x: z.string() },
      handler: async () => jsonResult({ ok: true }),
    };
    registerAll(fake.server as never, ctx, [okTool]);
    expect(fake.calls).toHaveLength(1);

    await fake.calls[0]!.handler({ x: 'hi' });

    const events = logs.filter((l) => ['tool invoked', 'tool completed', 'tool failed'].includes(l.msg));
    expect(events.map((l) => l.msg)).toEqual(['tool invoked', 'tool completed']);
    expect(events[0]!.fields).toEqual({ name: 'fake_ok' });
    expect(events[1]!.fields?.['name']).toBe('fake_ok');
    expect(events[1]!.fields?.['is_error']).toBe(false);
    expect(typeof events[1]!.fields?.['latency_ms']).toBe('number');
  });

  it('emits is_error:true on errorResult', async () => {
    const { ctx, logs } = buildCtx();
    const fake = buildFakeServer();
    const errTool: ToolDefinition = {
      name: 'fake_err',
      description: 'd',
      inputSchema: {},
      handler: async () => errorResult('boom'),
    };
    registerAll(fake.server as never, ctx, [errTool]);
    await fake.calls[0]!.handler({});
    const completed = logs.find((l) => l.msg === 'tool completed');
    expect(completed?.fields?.['is_error']).toBe(true);
  });

  it('emits "tool failed" + rethrows on a thrown error', async () => {
    const { ctx, logs } = buildCtx();
    const fake = buildFakeServer();
    const throwTool: ToolDefinition = {
      name: 'fake_throw',
      description: 'd',
      inputSchema: {},
      handler: async () => {
        throw new Error('kaboom');
      },
    };
    registerAll(fake.server as never, ctx, [throwTool]);
    await expect(fake.calls[0]!.handler({})).rejects.toThrow('kaboom');
    const failed = logs.find((l) => l.msg === 'tool failed');
    expect(failed).toBeDefined();
    expect(failed?.fields?.['name']).toBe('fake_throw');
    expect(failed?.fields?.['error']).toBe('kaboom');
  });

  it('does NOT log args content (privacy)', async () => {
    const { ctx, logs } = buildCtx();
    const fake = buildFakeServer();
    const tool: ToolDefinition = {
      name: 'fake_priv',
      description: 'd',
      inputSchema: { secret: z.string() },
      handler: async () => jsonResult({}),
    };
    registerAll(fake.server as never, ctx, [tool]);
    await fake.calls[0]!.handler({ secret: 'PASSWORD-DO-NOT-LEAK' });
    const allText = JSON.stringify(logs);
    expect(allText).not.toContain('PASSWORD-DO-NOT-LEAK');
  });
});
