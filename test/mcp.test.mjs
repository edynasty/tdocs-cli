import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { McpClient } from '../src/mcp.mjs';
import { TdocsApiError, TdocsAuthError } from '../src/errors.mjs';

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      await handler(req, res, body);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('McpClient', () => {
  it('parses JSON response on initialize and callTool', async () => {
    const srv = await startMockServer((req, res, body) => {
      assert.equal(req.headers.authorization, 'Bearer tok-123');
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'agentapi-mcp', version: '1.0.0' } },
        }));
        return;
      }
      if (body.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            structuredContent: { error_code: 0, error_msg: '', nick: 'Tester', user_id: 'u-1' },
            content: [{ type: 'text', text: '{"error_code":0,"nick":"Tester"}' }],
          },
        }));
      }
    });

    try {
      const client = new McpClient({ endpoint: srv.url, token: 'tok-123' });
      const init = await client.initialize();
      assert.equal(init.serverInfo.name, 'agentapi-mcp');

      const user = await client.callTool('manage.get_user_info', {});
      assert.equal(user.nick, 'Tester');
      assert.equal(user.user_id, 'u-1');
    } finally {
      await srv.close();
    }
  });

  it('parses text/event-stream SSE responses and content[0].text JSON fallback', async () => {
    const srv = await startMockServer((req, res, body) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const payload = {
        jsonrpc: '2.0',
        id: body.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ error_code: 0, file_id: 'doc-sse-1' }) }],
        },
      };
      res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    });

    try {
      const client = new McpClient({ endpoint: srv.url, token: 'tok-sse' });
      const out = await client.callTool('manage.query_file_info', { file_id: 'doc-sse-1' });
      assert.equal(out.file_id, 'doc-sse-1');
    } finally {
      await srv.close();
    }
  });

  it('throws TdocsApiError when structuredContent has non-zero error_code', async () => {
    const srv = await startMockServer((req, res, body) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            error_code: 40001,
            error_msg: 'title exceeds 36 chars',
            trace_id: 'trace-xyz',
          },
        },
      }));
    });

    try {
      const client = new McpClient({ endpoint: srv.url, token: 'tok-err' });
      await assert.rejects(
        () => client.callTool('manage.create_file', { type: 8, title: 'x'.repeat(50) }),
        (err) => {
          assert.ok(err instanceof TdocsApiError);
          assert.equal(err.errorCode, 40001);
          assert.equal(err.traceId, 'trace-xyz');
          assert.match(err.message, /title exceeds 36 chars/);
          return true;
        },
      );
    } finally {
      await srv.close();
    }
  });

  it('retries once on HTTP 401 when onUnauthorized refreshes token', async () => {
    let calls = 0;
    const srv = await startMockServer((req, res, body) => {
      calls += 1;
      if (req.headers.authorization === 'Bearer expired-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_token' }));
        return;
      }
      assert.equal(req.headers.authorization, 'Bearer fresh-token');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { structuredContent: { error_code: 0, ok: true } },
      }));
    });

    try {
      let refreshed = 0;
      const client = new McpClient({
        endpoint: srv.url,
        token: 'expired-token',
        onUnauthorized: async () => {
          refreshed += 1;
          return 'fresh-token';
        },
      });
      const out = await client.callTool('manage.get_user_info', {});
      assert.equal(out.ok, true);
      assert.equal(refreshed, 1);
      assert.equal(calls, 2);

      const clientNoRefresh = new McpClient({ endpoint: srv.url, token: 'expired-token' });
      await assert.rejects(() => clientNoRefresh.callTool('manage.get_user_info', {}), TdocsAuthError);
    } finally {
      await srv.close();
    }
  });

  it('caches tools/list on disk and honors refresh=true', async () => {
    let listCalls = 0;
    const srv = await startMockServer((req, res, body) => {
      if (body.method === 'tools/list') {
        listCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{ name: `tool.v${listCalls}`, description: 'demo', inputSchema: { type: 'object' } }],
          },
        }));
      }
    });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-cache-'));
    const cacheFile = path.join(tmpDir, 'tools-enterprise.json');

    try {
      const client = new McpClient({ endpoint: srv.url, token: 'tok-cache' });
      const first = await client.listTools({ cacheFile });
      assert.equal(first[0].name, 'tool.v1');
      assert.equal(listCalls, 1);

      const second = await client.listTools({ cacheFile });
      assert.equal(second[0].name, 'tool.v1');
      assert.equal(listCalls, 1);

      const refreshed = await client.listTools({ cacheFile, refresh: true });
      assert.equal(refreshed[0].name, 'tool.v2');
      assert.equal(listCalls, 2);
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
