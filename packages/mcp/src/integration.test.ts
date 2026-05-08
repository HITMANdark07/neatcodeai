import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '@neatcodeai/core';

const SERVER_BIN = join(__dirname, '..', 'dist', 'index.js');

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

class McpClient {
  private buffer = '';
  private pending = new Map<number, (r: JsonRpcResponse) => void>();
  private nextId = 1;
  constructor(private readonly proc: ChildProcessWithoutNullStreams) {
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as JsonRpcResponse;
          if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            this.pending.get(msg.id)!(msg);
            this.pending.delete(msg.id);
          }
        } catch {
          // ignore malformed lines
        }
      }
    });
  }

  send(method: string, params: unknown = {}): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.proc.stdin.write(`${payload}\n`);
    });
  }

  notify(method: string, params: unknown = {}): void {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    this.proc.stdin.write(`${payload}\n`);
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.proc.once('exit', () => resolve());
      this.proc.stdin.end();
    });
  }
}

async function initialize(client: McpClient): Promise<void> {
  await client.send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'integration-test', version: '1.0' },
  });
  client.notify('notifications/initialized');
}

describe('mcp server integration', () => {
  let tmp: string;
  let proc: ChildProcessWithoutNullStreams;
  let client: McpClient;

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'neatcode-mcp-int-'));
    mkdirSync(join(tmp, '.neatcode'), { recursive: true });

    const db = new Database(join(tmp, '.neatcode', 'graph.db'));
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
      ],
      [],
    );
    db.recordFile('src/billing.ts', 'h1', 'ok');
    db.close();

    proc = spawn('node', [SERVER_BIN], { cwd: tmp, stdio: 'pipe' });
    client = new McpClient(proc);
    await initialize(client);
  });

  afterAll(async () => {
    await client.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('lists all eleven tools (v0.1.3: + derive_candidates + accept_derived_candidates)', async () => {
    const res = await client.send('tools/list');
    const tools = (res.result as { tools: { name: string }[] }).tools;
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'accept_derived_candidates',
      'accept_proposed_rule',
      'add_note',
      'derive_candidates',
      'find_node',
      'get_repo_overview',
      'get_rules',
      'propose_rule_from_prompt',
      'query_graph',
      'trace_flow',
      'validate_diff',
    ]);
  });

  it('query_graph returns hits with staleness from real on-disk db', async () => {
    const res = await client.send('tools/call', {
      name: 'query_graph',
      arguments: { query: 'refund' },
    });
    const content = (res.result as { content: { type: string; text: string }[] }).content;
    const text = content[0]!.text;
    const payload = JSON.parse(text);

    expect(payload.query).toBe('refund');
    expect(payload.total_hits).toBeGreaterThan(0);
    expect(payload.hits[0].name).toBe('refund');
    expect(payload.staleness.indexed_file_count).toBe(1);
    expect(payload.staleness.last_sync_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('find_node returns the exact-name match', async () => {
    const res = await client.send('tools/call', {
      name: 'find_node',
      arguments: { name: 'BillingController' },
    });
    const content = (res.result as { content: { type: string; text: string }[] }).content;
    const payload = JSON.parse(content[0]!.text);
    expect(payload.matches.length).toBe(1);
    expect(payload.matches[0].qualified_name).toBe(
      'src/billing.ts::BillingController',
    );
  });

  it('get_repo_overview returns markdown with staleness footer', async () => {
    const res = await client.send('tools/call', {
      name: 'get_repo_overview',
      arguments: {},
    });
    const content = (res.result as { content: { type: string; text: string }[] }).content;
    const text = content[0]!.text;
    expect(text).toContain('# Repo Overview');
    expect(text).toContain('Last sync:');
  });

  it('add_note appends to .neatcode/memory/', async () => {
    const res = await client.send('tools/call', {
      name: 'add_note',
      arguments: { content: 'integration-test note' },
    });
    const content = (res.result as { content: { type: string; text: string }[] }).content;
    const payload = JSON.parse(content[0]!.text);
    expect(payload.ok).toBe(true);
    expect(payload.path).toMatch(/^\.neatcode\/memory\/notes-\d{4}-\d{2}-\d{2}\.md$/);
    expect(payload.bytes_written).toBeGreaterThan(0);
  });
});
