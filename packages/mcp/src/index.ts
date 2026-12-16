#!/usr/bin/env node
import { getRequestListener } from '@hono/node-server';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { Hono } from 'hono';
import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { BrowserUsableEngine } from '@browserusable/core';
import { createBrowserUsableMcpServer, type McpProfile } from './server.js';

export {
  createBrowserUsableMcpServer,
  getToolCatalog,
  type McpProfile,
  type McpToolSummary,
} from './server.js';

/**
 * Handles MCP Streamable HTTP (/mcp) and legacy SSE (/sse, /messages) directly on Node's
 * IncomingMessage/ServerResponse — avoids Hono/node-server RESPONSE_ALREADY_SENT internals.
 * Returns true if the request path was handled, false otherwise.
 */
export function createMcpNodeHandler(
  engine: BrowserUsableEngine,
  options: { profile?: McpProfile } = {}
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const profile = options.profile ?? 'full';
  const sseTransports = new Map<string, SSEServerTransport>();

  return async (req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsed.pathname;

    if (pathname === '/mcp') {
      const server = createBrowserUsableMcpServer(engine, { profile });
      const httpTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(httpTransport);
      res.on('close', () => {
        void httpTransport.close();
        void server.close();
      });
      await httpTransport.handleRequest(req, res);
      return true;
    }

    if (pathname === '/sse') {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET' });
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return true;
      }
      const sse = new SSEServerTransport('/messages', res);
      const sid = sse.sessionId || crypto.randomUUID();
      const server = createBrowserUsableMcpServer(engine, { profile });
      sseTransports.set(sid, sse);
      res.on('close', () => {
        sseTransports.delete(sid);
        void sse.close().catch(() => undefined);
        void server.close().catch(() => undefined);
      });
      await server.connect(sse);
      return true;
    }

    if (pathname === '/messages') {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return true;
      }
      const sid = parsed.searchParams.get('sessionId') ?? '';
      const sse = sseTransports.get(sid);
      if (!sse) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'SSE session not found' }));
        return true;
      }
      await sse.handlePostMessage(req, res);
      return true;
    }

    return false;
  };
}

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
  app.get('/health', (c) => c.json({ ok: true, server: 'browserusable-mcp', transport, profile }));

  const handleMcp = createMcpNodeHandler(engine, { profile });
  const honoListener = getRequestListener(app.fetch);
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        if (await handleMcp(req, res)) return;
        await honoListener(req, res);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: (err as Error).message || 'Internal Server Error' }));
        }
      }
    })();
  });

  server.listen(port, host, () => {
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
