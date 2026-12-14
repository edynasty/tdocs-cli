import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { TdocsAuthError, TdocsError } from './errors.mjs';

export function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export async function discoverOAuth(discoveryUrl, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(discoveryUrl, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new TdocsAuthError(`OAuth discovery failed at ${discoveryUrl} (HTTP ${res.status})`);
  }
  return res.json();
}

export async function registerClient(registrationEndpoint, redirectUri, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'tdocs-cli',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new TdocsAuthError(
      `OAuth dynamic client registration failed (HTTP ${res.status}): ${text.slice(0, 300)}`,
    );
  }
  const data = await res.json();
  if (!data.client_id) {
    throw new TdocsAuthError('OAuth dynamic client registration did not return client_id');
  }
  return data;
}

export function openUrlInBrowser(url) {
  return new Promise((resolve) => {
    let cmd;
    let args;
    if (process.platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else if (process.platform === 'win32') {
      cmd = 'cmd';
      args = ['/c', 'start', '', url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => resolve(false));
    child.unref();
    resolve(true);
  });
}

function normalizeTokenResponse(data, extras = {}) {
  if (!data || !data.access_token) {
    throw new TdocsAuthError(
      `OAuth token response missing access_token: ${JSON.stringify(data || {}).slice(0, 300)}`,
    );
  }
  const expiresIn = Number(data.expires_in) || 3600;
  return {
    ...extras,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || extras.refreshToken || '',
    expiresAt: Date.now() + expiresIn * 1000,
    tokenType: data.token_type || 'Bearer',
    scope: data.scope || '',
  };
}

export async function refreshAccessToken({
  tokenEndpoint,
  clientId,
  refreshToken,
  fetchImpl = globalThis.fetch,
}) {
  if (!tokenEndpoint || !refreshToken) {
    throw new TdocsAuthError('Missing tokenEndpoint or refreshToken for refresh');
  }
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  if (clientId) {
    form.set('client_id', clientId);
  }

  const res = await fetchImpl(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new TdocsAuthError(`OAuth token refresh failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  return normalizeTokenResponse(data, { clientId, tokenEndpoint, refreshToken });
}

export async function runLoopbackLogin({
  discoveryUrl,
  scopes = ['docs:read', 'docs:write', 'docs:manage'],
  openBrowser = openUrlInBrowser,
  onAuthUrl = null,
  timeoutMs = 180_000,
  fetchImpl = globalThis.fetch,
}) {
  const meta = await discoverOAuth(discoveryUrl, fetchImpl);
  if (!meta.authorization_endpoint || !meta.token_endpoint) {
    throw new TdocsAuthError('OAuth discovery metadata missing authorization_endpoint or token_endpoint');
  }

  const { verifier, challenge } = createPkcePair();
  const state = crypto.randomBytes(16).toString('hex');

  let resolveCode;
  let rejectCode;
  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname !== '/callback') {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const err = reqUrl.searchParams.get('error');
    if (err) {
      const desc = reqUrl.searchParams.get('error_description') || err;
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><body><h2>Authorization failed</h2><p>${desc}</p></body></html>`);
      rejectCode(new TdocsAuthError(`Authorization rejected: ${desc}`));
      return;
    }

    const returnedState = reqUrl.searchParams.get('state');
    const code = reqUrl.searchParams.get('code');
    if (!code || returnedState !== state) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h2>Invalid callback parameters</h2></body></html>');
      rejectCode(new TdocsAuthError('OAuth callback missing code or state mismatch'));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<html><body><h2>Tencent Docs authorization complete</h2><p>You can close this tab and return to the terminal.</p></body></html>',
    );
    resolveCode(code);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  let timer;
  try {
    let clientId = 'tdocs-cli';
    if (meta.registration_endpoint) {
      const reg = await registerClient(meta.registration_endpoint, redirectUri, fetchImpl);
      clientId = reg.client_id;
    }

    const authUrl = new URL(meta.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', scopes.join(' '));
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    if (typeof onAuthUrl === 'function') {
      onAuthUrl(authUrl.toString());
    }
    await openBrowser(authUrl.toString());

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new TdocsError(`OAuth login timed out after ${Math.round(timeoutMs / 1000)}s`, 'AUTH_TIMEOUT'));
      }, timeoutMs);
    });

    const code = await Promise.race([codePromise, timeoutPromise]);

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    });

    const tokenRes = await fetchImpl(meta.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
    });
    if (!tokenRes.ok) {
      const text = await tokenRes.text().catch(() => '');
      throw new TdocsAuthError(`OAuth code exchange failed (HTTP ${tokenRes.status}): ${text.slice(0, 300)}`);
    }
    const tokenData = await tokenRes.json();
    return normalizeTokenResponse(tokenData, {
      clientId,
      tokenEndpoint: meta.token_endpoint,
    });
  } finally {
    if (timer) clearTimeout(timer);
    await new Promise((r) => server.close(r));
  }
}

export async function runDeviceCodeLogin({
  discoveryUrl,
  scopes = ['docs:read', 'docs:write', 'docs:manage'],
  onPrompt = null,
  fetchImpl = globalThis.fetch,
}) {
  const meta = await discoverOAuth(discoveryUrl, fetchImpl);
  if (!meta.device_authorization_endpoint || !meta.token_endpoint) {
    throw new TdocsAuthError('This profile does not advertise device_authorization_endpoint');
  }

  let clientId = 'tdocs-cli';
  if (meta.registration_endpoint) {
    const reg = await registerClient(
      meta.registration_endpoint,
      'http://127.0.0.1/callback',
      fetchImpl,
    ).catch(() => null);
    if (reg && reg.client_id) clientId = reg.client_id;
  }

  const devForm = new URLSearchParams({
    client_id: clientId,
    scope: scopes.join(' '),
  });
  const devRes = await fetchImpl(meta.device_authorization_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: devForm.toString(),
  });
  if (!devRes.ok) {
    const text = await devRes.text().catch(() => '');
    throw new TdocsAuthError(`Device authorization failed (HTTP ${devRes.status}): ${text.slice(0, 300)}`);
  }
  const devData = await devRes.json();
  if (typeof onPrompt === 'function') {
    onPrompt(devData);
  }

  let intervalMs = Math.max(10, Math.round((Number(devData.interval) || 5) * 1000));
  const deadline = Date.now() + (Number(devData.expires_in) || 600) * 1000;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const pollForm = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: devData.device_code,
      client_id: clientId,
    });
    const pollRes = await fetchImpl(meta.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: pollForm.toString(),
    });
    const body = await pollRes.json().catch(() => ({}));
    if (pollRes.ok && body.access_token) {
      return normalizeTokenResponse(body, {
        clientId,
        tokenEndpoint: meta.token_endpoint,
      });
    }
    if (body.error === 'authorization_pending') {
      continue;
    }
    if (body.error === 'slow_down') {
      intervalMs += 2000;
      continue;
    }
    throw new TdocsAuthError(`Device login failed: ${body.error_description || body.error || pollRes.status}`);
  }

  throw new TdocsError('Device code authorization expired', 'AUTH_TIMEOUT');
}
