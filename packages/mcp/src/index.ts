#!/usr/bin/env node
import { serve } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';

function alreadySentResponse(): Response {
  const res = new Response(null, { headers: { 'x-hono-already-sent': 'true' } });
  if (typeof RESPONSE_ALREADY_SENT === 'object') {
    void res.ok;
  }
  return res;
}
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { Hono } from 'hono';
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BrowserUsableEngine } from '@browserusable/core';
import { createBrowserUsableMcpServer, type McpProfile } from './server.js';

export {
  createBrowserUsableMcpServer,
  getToolCatalog,
  type McpProfile,
  type McpToolSummary,
} from './server.js';

export interface StartMcpOptions {
  transport?: 'stdio' | 'http' | 'sse';
  port?: number;
  host?: string;
  profile?: McpProfile;
  engine?: BrowserUsableEngine;
}

export async function runMcpServer(opts: StartMcpOptions = {}): Promise<void> {
  const transport =
    opts.transport ??
    (process.env.HTTP_STREAMABLE_SERVER === 'true'
      ? 'http'
      : process.env.SSE_LOCAL === 'true'
        ? 'sse'
        : 'stdio');
  const profile: McpProfile =
    opts.profile ?? (process.env.BROWSERUSABLE_MCP_PROFILE as McpProfile | undefined) ?? 'full';

  const engine =
    opts.engine ??
    (await BrowserUsableEngine.create({
      enableScheduler: transport !== 'stdio',
    }));

  if (transport === 'stdio') {
    const server = createBrowserUsableMcpServer(engine, { profile });
    const stdioTransport = new StdioServerTransport();
    await server.connect(stdioTransport);
    const cleanup = () => {
      engine.close();
      process.exit(0);
    };
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);
    return;
  }

  // HTTP Streamable + SSE combined local MCP server
  const port = opts.port ?? Number.parseInt(process.env.PORT ?? '3003', 10);
  const host = opts.host ?? process.env.HOST ?? '127.0.0.1';
  const app = new Hono();
  const sseTransports = new Map<string, SSEServerTransport>();

  app.get('/health', (c) => c.json({ ok: true, server: 'browserusable-mcp', transport, profile }));

  const handleStreamable = async (c: { env: { incoming: IncomingMessage; outgoing: ServerResponse } }) => {
    const server = createBrowserUsableMcpServer(engine, { profile });
    const httpTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(httpTransport);
    await httpTransport.handleRequest(c.env.incoming, c.env.outgoing);
    c.env.outgoing.on('close', () => {
      void httpTransport.close();
      void server.close();
    });
  };

  app.all('/mcp', async (c) => {
    await handleStreamable(c as unknown as { env: { incoming: IncomingMessage; outgoing: ServerResponse } });
    return alreadySentResponse();
  });

  app.get('/sse', async (c) => {
    const env = (c as unknown as { env: { incoming: IncomingMessage; outgoing: ServerResponse } }).env;
    const sse = new SSEServerTransport('/messages', env.outgoing);
    const sid = sse.sessionId || crypto.randomUUID();
    sseTransports.set(sid, sse);
    env.outgoing.on('close', () => sseTransports.delete(sid));
    const server = createBrowserUsableMcpServer(engine, { profile });
    await server.connect(sse);
    return alreadySentResponse();
  });

  app.post('/messages', async (c) => {
    const sid = c.req.query('sessionId') ?? '';
    const sse = sseTransports.get(sid);
    if (!sse) return c.json({ error: 'SSE session not found' }, 404);
    const env = (c as unknown as { env: { incoming: IncomingMessage; outgoing: ServerResponse } }).env;
    await sse.handlePostMessage(env.incoming, env.outgoing);
    return alreadySentResponse();
  });

  serve({ fetch: app.fetch, port, hostname: host }, () => {
    console.error(`BrowserUsable MCP server listening on http://${host}:${port} (POST /mcp, GET /sse)`);
  });
}

// Run when executed directly as CLI binary
const isMain = process.argv[1]?.includes('mcp/dist/index') || process.argv[1]?.endsWith('browserusable-mcp');
if (isMain) {
  const args = process.argv.slice(2);
  let transport: 'stdio' | 'http' | 'sse' | undefined;
  let port: number | undefined;
  let profile: McpProfile | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--transport' && args[i + 1]) transport = args[++i] as 'stdio' | 'http' | 'sse';
    else if (args[i] === '--port' && args[i + 1]) port = Number.parseInt(args[++i], 10);
    else if (args[i] === '--profile' && args[i + 1]) profile = args[++i] as McpProfile;
  }
  runMcpServer({ transport, port, profile }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
