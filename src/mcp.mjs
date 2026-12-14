import fs from 'node:fs/promises';
import path from 'node:path';
import { TdocsApiError, TdocsAuthError, TdocsError } from './errors.mjs';

const PROTOCOL_VERSION = '2025-03-26';

export function parseSseJsonRpc(text, targetId = undefined) {
  const messages = [];
  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') continue;
    try {
      messages.push(JSON.parse(joined));
    } catch {
      // Ignore non-JSON SSE comments/pings
    }
  }
  if (messages.length === 0) {
    throw new TdocsError('Empty or unparseable SSE response from MCP endpoint', 'PROTOCOL_ERROR');
  }
  if (targetId !== undefined) {
    const exact = messages.find((m) => m && m.id === targetId);
    if (exact) return exact;
  }
  return messages[messages.length - 1];
}

export function extractToolPayload(toolName, result) {
  if (!result || typeof result !== 'object') {
    return result;
  }
  let payload = result.structuredContent;

  if (payload === undefined && Array.isArray(result.content)) {
    const textPart = result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string');
    if (textPart) {
      try {
        payload = JSON.parse(textPart.text);
      } catch {
        payload = { text: textPart.text };
      }
    }
  }

  if (payload && typeof payload === 'object') {
    if (typeof payload.error_code === 'number' && payload.error_code !== 0) {
      throw new TdocsApiError(
        toolName,
        payload.error_code,
        payload.error_msg || payload.error || '',
        payload.trace_id || '',
      );
    }
    if (result.isError) {
      throw new TdocsApiError(
        toolName,
        payload.error_code ?? -1,
        payload.error_msg || payload.text || 'MCP tool returned isError=true',
        payload.trace_id || '',
      );
    }
    return payload;
  }

  if (result.isError) {
    throw new TdocsApiError(toolName, -1, 'MCP tool returned isError=true');
  }
  return result;
}

export class McpClient {
  constructor({
    endpoint,
    token = '',
    onUnauthorized = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 60_000,
    clientInfo = { name: 'tdocs-cli', version: '0.1.0' },
  }) {
    if (!endpoint) {
      throw new TdocsError('MCP endpoint is required', 'INVALID_CONFIG');
    }
    this.endpoint = endpoint;
    this.token = token;
    this.onUnauthorized = onUnauthorized;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.clientInfo = clientInfo;
    this.sessionId = null;
    this._nextId = 1;
  }

  async rpc(method, params = {}, { allowRetry = true } = {}) {
    if (!this.token) {
      throw new TdocsAuthError(
        'No authentication token configured. Run `tdocs auth login` or `tdocs auth set-token`.',
      );
    }

    const id = this._nextId++;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.token}`,
    };
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let res;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new TdocsError(`Request to ${this.endpoint} timed out after ${this.timeoutMs}ms`, 'TIMEOUT');
      }
      throw new TdocsError(`Network error contacting ${this.endpoint}: ${err.message}`, 'NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 401 || res.status === 403) {
      if (res.status === 401 && allowRetry && typeof this.onUnauthorized === 'function') {
        const refreshed = await this.onUnauthorized();
        if (refreshed && refreshed !== this.token) {
          this.token = refreshed;
          return this.rpc(method, params, { allowRetry: false });
        }
      }
      const errBody = await res.text().catch(() => '');
      throw new TdocsAuthError(
        `Authentication failed (HTTP ${res.status}). Token may be expired or invalid. Run \`tdocs auth login\` or \`tdocs auth set-token\`.`,
        { status: res.status, body: errBody.slice(0, 300) },
      );
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new TdocsError(`MCP HTTP error ${res.status}: ${errBody.slice(0, 400)}`, 'HTTP_ERROR', {
        status: res.status,
      });
    }

    const returnedSession = res.headers.get('mcp-session-id');
    if (returnedSession) {
      this.sessionId = returnedSession;
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const rawText = await res.text();
    let msg;
    if (contentType.includes('text/event-stream')) {
      msg = parseSseJsonRpc(rawText, id);
    } else {
      try {
        msg = JSON.parse(rawText);
      } catch (err) {
        throw new TdocsError(
          `Failed to parse JSON response from MCP endpoint: ${err.message}`,
          'PROTOCOL_ERROR',
          { preview: rawText.slice(0, 300) },
        );
      }
    }

    if (msg.error) {
      throw new TdocsError(
        `MCP JSON-RPC error [${msg.error.code}]: ${msg.error.message}`,
        'RPC_ERROR',
        msg.error,
      );
    }
    return msg.result;
  }

  async initialize() {
    return this.rpc('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: this.clientInfo,
    });
  }

  async listTools({ cacheFile = null, refresh = false, maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
    if (cacheFile && !refresh) {
      try {
        const raw = await fs.readFile(cacheFile, 'utf8');
        const cached = JSON.parse(raw);
        if (
          cached &&
          Array.isArray(cached.tools) &&
          typeof cached.fetchedAt === 'number' &&
          Date.now() - cached.fetchedAt < maxAgeMs
        ) {
          return cached.tools;
        }
      } catch {
        // Cache miss or invalid cache; re-fetch
      }
    }

    const tools = [];
    let cursor = undefined;
    for (let page = 0; page < 50; page++) {
      const params = cursor ? { cursor } : {};
      const result = await this.rpc('tools/list', params);
      if (result && Array.isArray(result.tools)) {
        tools.push(...result.tools);
      }
      if (result && result.nextCursor) {
        cursor = result.nextCursor;
      } else {
        break;
      }
    }

    if (cacheFile) {
      await fs.mkdir(path.dirname(cacheFile), { recursive: true });
      await fs.writeFile(
        cacheFile,
        JSON.stringify({ fetchedAt: Date.now(), endpoint: this.endpoint, tools }, null, 2),
        'utf8',
      );
    }
    return tools;
  }

  async callTool(name, args = {}) {
    const result = await this.rpc('tools/call', { name, arguments: args });
    return extractToolPayload(name, result);
  }
}
