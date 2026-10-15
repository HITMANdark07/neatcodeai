import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildContext } from './context.js';
import { registerAll } from './tools/registry.js';

const { version } = createRequire(import.meta.url)('../package.json') as {
  version: string;
};

const ctx = buildContext(process.cwd());

const server = new McpServer({ name: 'neatcode-mcp', version });

registerAll(server, ctx);

const transport = new StdioServerTransport();
await server.connect(transport);

ctx.log.info('mcp server ready', {
  repoRoot: ctx.repo?.repoRoot ?? null,
  repoError: ctx.repoError,
});
