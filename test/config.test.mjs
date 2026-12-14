import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  PROFILES,
  getConfigPaths,
  loadConfig,
  saveConfig,
  resolveAuth,
  setProfileToken,
} from '../src/config.mjs';
import {
  TdocsError,
  TdocsApiError,
  TdocsAuthError,
  TdocsConflictError,
  maskToken,
} from '../src/errors.mjs';

describe('errors & maskToken', () => {
  it('masks bearer tokens safely without exposing full secret', () => {
    assert.equal(maskToken('abcd1234567890ef1234567890abcdef'), 'abcd****cdef');
    assert.equal(maskToken('short'), '****');
    assert.equal(maskToken(''), '');
    assert.equal(maskToken(null), '');
  });

  it('constructs typed errors with structured fields', () => {
    const apiErr = new TdocsApiError('manage.list_file', 10042, 'invalid param', 'trace-123');
    assert.ok(apiErr instanceof TdocsError);
    assert.equal(apiErr.code, 'API_ERROR');
    assert.equal(apiErr.tool, 'manage.list_file');
    assert.equal(apiErr.errorCode, 10042);
    assert.equal(apiErr.traceId, 'trace-123');

    const authErr = new TdocsAuthError('missing token');
    assert.equal(authErr.code, 'AUTH_ERROR');

    const conflictErr = new TdocsConflictError('remote changed', { file: 'README.md' });
    assert.equal(conflictErr.code, 'CONFLICT_ERROR');
    assert.deepEqual(conflictErr.details, { file: 'README.md' });
  });
});

describe('config paths & storage', () => {
  it('resolves POSIX and Windows config/cache paths accurately', () => {
    const mac = getConfigPaths({ platform: 'darwin', homeDir: '/Users/alice', env: {} });
    assert.equal(mac.configFile, '/Users/alice/.config/tdocs/config.json');
    assert.equal(mac.cacheDir, '/Users/alice/.cache/tdocs');

    const xdg = getConfigPaths({
      platform: 'linux',
      homeDir: '/home/bob',
      env: { XDG_CONFIG_HOME: '/tmp/cfg', XDG_CACHE_HOME: '/tmp/cache' },
    });
    assert.equal(xdg.configFile, '/tmp/cfg/tdocs/config.json');
    assert.equal(xdg.cacheDir, '/tmp/cache/tdocs');

    const win = getConfigPaths({
      platform: 'win32',
      homeDir: 'C:\\Users\\carol',
      env: { APPDATA: 'C:\\Users\\carol\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\carol\\AppData\\Local' },
    });
    assert.equal(win.configFile, path.win32.join('C:\\Users\\carol\\AppData\\Roaming', 'tdocs', 'config.json'));
    assert.equal(win.cacheDir, path.win32.join('C:\\Users\\carol\\AppData\\Local', 'tdocs', 'cache'));
  });

  it('saves config with 0600 permissions on POSIX and loads back', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-cfg-'));
    try {
      const paths = {
        configDir: tmpDir,
        configFile: path.join(tmpDir, 'config.json'),
        cacheDir: path.join(tmpDir, 'cache'),
      };
      const empty = await loadConfig(paths);
      assert.equal(empty.defaultProfile, 'enterprise');
      assert.deepEqual(empty.profiles, {});

      await setProfileToken({ profile: 'enterprise', token: 'secret-token-123456', paths });
      const loaded = await loadConfig(paths);
      assert.equal(loaded.profiles.enterprise.token, 'secret-token-123456');

      if (process.platform !== 'win32') {
        const stat = await fs.stat(paths.configFile);
        assert.equal(stat.mode & 0o777, 0o600);
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('applies token precedence: --token > TDOCS_TOKEN > TENCENT_DOCS_TOKEN > config', () => {
    const cfg = {
      defaultProfile: 'enterprise',
      profiles: {
        enterprise: { token: 'cfg-token-1111' },
        personal: { token: 'personal-token-2222' },
      },
    };

    const r1 = resolveAuth({
      tokenFlag: 'flag-token',
      env: { TDOCS_TOKEN: 'env1', TENCENT_DOCS_TOKEN: 'env2' },
      config: cfg,
    });
    assert.equal(r1.token, 'flag-token');
    assert.equal(r1.source, 'flag');
    assert.equal(r1.endpoint, PROFILES.enterprise.endpoint);

    const r2 = resolveAuth({
      env: { TDOCS_TOKEN: 'env1', TENCENT_DOCS_TOKEN: 'env2' },
      config: cfg,
    });
    assert.equal(r2.token, 'env1');
    assert.equal(r2.source, 'env:TDOCS_TOKEN');

    const r3 = resolveAuth({
      env: { TENCENT_DOCS_TOKEN: 'env2' },
      config: cfg,
    });
    assert.equal(r3.token, 'env2');
    assert.equal(r3.source, 'env:TENCENT_DOCS_TOKEN');

    const r4 = resolveAuth({ profile: 'personal', env: {}, config: cfg });
    assert.equal(r4.token, 'personal-token-2222');
    assert.equal(r4.source, 'config');
    assert.equal(r4.endpoint, PROFILES.personal.endpoint);
  });
});
