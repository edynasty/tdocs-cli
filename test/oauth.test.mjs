import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

import {
  createPkcePair,
  runLoopbackLogin,
  refreshAccessToken,
  runDeviceCodeLogin,
} from '../src/oauth.mjs';

function startOAuthServer() {
  return new Promise((resolve) => {
    let devicePollCount = 0;
    let lastRegisteredRedirect = '';
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      let raw = '';
      for await (const chunk of req) raw += chunk;

      if (url.pathname === '/.well-known/oauth-authorization-server') {
        const base = `http://127.0.0.1:${server.address().port}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          device_authorization_endpoint: `${base}/oauth/device`,
          code_challenge_methods_supported: ['S256'],
        }));
        return;
      }

      if (url.pathname === '/oauth/register') {
        const body = JSON.parse(raw);
        lastRegisteredRedirect = body.redirect_uris[0];
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          client_id: 'dyn-client-42',
          token_endpoint_auth_method: 'none',
          redirect_uris: body.redirect_uris,
        }));
        return;
      }

      if (url.pathname === '/oauth/device') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          device_code: 'dev-code-99',
          user_code: 'ABCD-1234',
          verification_uri: 'https://docs.qq.com/device',
          interval: 0.01,
          expires_in: 60,
        }));
        return;
      }

      if (url.pathname === '/oauth/token') {
        const params = new URLSearchParams(raw);
        const grantType = params.get('grant_type');
        if (grantType === 'authorization_code') {
          assert.equal(params.get('client_id'), 'dyn-client-42');
          assert.equal(params.get('redirect_uri'), lastRegisteredRedirect);
          assert.ok(params.get('code_verifier'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'oauth-access-1',
            refresh_token: 'oauth-refresh-1',
            expires_in: 3600,
            token_type: 'Bearer',
          }));
          return;
        }
        if (grantType === 'refresh_token') {
          assert.equal(params.get('refresh_token'), 'oauth-refresh-1');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'oauth-access-2',
            refresh_token: 'oauth-refresh-2',
            expires_in: 7200,
          }));
          return;
        }
        if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
          devicePollCount += 1;
          if (devicePollCount === 1) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'authorization_pending' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'device-access-1',
            refresh_token: 'device-refresh-1',
            expires_in: 1800,
          }));
          return;
        }
      }

      res.writeHead(404);
      res.end('not found');
    });

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        discoveryUrl: `http://127.0.0.1:${port}/.well-known/oauth-authorization-server`,
        tokenEndpoint: `http://127.0.0.1:${port}/oauth/token`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('oauth 2.1 engine', () => {
  it('generates valid PKCE S256 verifier and challenge', () => {
    const { verifier, challenge } = createPkcePair();
    assert.ok(verifier.length >= 43);
    const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
    assert.equal(challenge, expected);
  });

  it('completes discovery + DCR + PKCE loopback login', async () => {
    const srv = await startOAuthServer();
    try {
      const result = await runLoopbackLogin({
        discoveryUrl: srv.discoveryUrl,
        scopes: ['docs:read', 'docs:write', 'docs:manage'],
        openBrowser: async (authUrl) => {
          const parsed = new URL(authUrl);
          assert.equal(parsed.searchParams.get('client_id'), 'dyn-client-42');
          assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
          const redirectUri = parsed.searchParams.get('redirect_uri');
          const state = parsed.searchParams.get('state');
          const cb = new URL(redirectUri);
          cb.searchParams.set('code', 'auth-code-777');
          cb.searchParams.set('state', state);
          await fetch(cb.toString());
        },
        timeoutMs: 5000,
      });

      assert.equal(result.accessToken, 'oauth-access-1');
      assert.equal(result.refreshToken, 'oauth-refresh-1');
      assert.equal(result.clientId, 'dyn-client-42');
      assert.ok(result.expiresAt > Date.now());
    } finally {
      await srv.close();
    }
  });

  it('refreshes access token via refresh_token grant', async () => {
    const srv = await startOAuthServer();
    try {
      const refreshed = await refreshAccessToken({
        tokenEndpoint: srv.tokenEndpoint,
        clientId: 'dyn-client-42',
        refreshToken: 'oauth-refresh-1',
      });
      assert.equal(refreshed.accessToken, 'oauth-access-2');
      assert.equal(refreshed.refreshToken, 'oauth-refresh-2');
    } finally {
      await srv.close();
    }
  });

  it('completes device_code polling flow', async () => {
    const srv = await startOAuthServer();
    try {
      let promptedCode = '';
      const result = await runDeviceCodeLogin({
        discoveryUrl: srv.discoveryUrl,
        scopes: ['docs:read'],
        onPrompt: (info) => {
          promptedCode = info.user_code;
        },
      });
      assert.equal(promptedCode, 'ABCD-1234');
      assert.equal(result.accessToken, 'device-access-1');
      assert.equal(result.refreshToken, 'device-refresh-1');
    } finally {
      await srv.close();
    }
  });
});
