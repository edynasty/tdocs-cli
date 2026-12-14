import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TdocsError } from './errors.mjs';

export const PROFILES = Object.freeze({
  enterprise: Object.freeze({
    name: 'enterprise',
    label: 'Tencent Docs Enterprise (OA/SaaS)',
    endpoint: 'https://saas.docs.qq.com/api/v6/open/agent/mcp',
    discoveryUrl: 'https://saas.docs.qq.com/.well-known/oauth-authorization-server',
    tokenPortalUrl: 'https://saas.docs.qq.com/scenario/open-claw.html',
    scopes: ['docs:read', 'docs:write', 'docs:manage'],
  }),
  personal: Object.freeze({
    name: 'personal',
    label: 'Tencent Docs Personal',
    endpoint: 'https://docs.qq.com/openapi/mcp',
    discoveryUrl: 'https://docs.qq.com/.well-known/oauth-authorization-server',
    tokenPortalUrl: 'https://docs.qq.com/open/auth/mcp.html',
    scopes: ['docs:read', 'docs:write', 'docs:manage'],
  }),
});

export function assertValidProfile(profileName) {
  if (!PROFILES[profileName]) {
    throw new TdocsError(
      `Unknown profile "${profileName}". Expected one of: ${Object.keys(PROFILES).join(', ')}`,
      'INVALID_PROFILE',
    );
  }
  return PROFILES[profileName];
}

export function getConfigPaths({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const pathLib = platform === 'win32' ? path.win32 : path.posix;

  if (env.TDOCS_CONFIG_DIR) {
    const configDir = env.TDOCS_CONFIG_DIR;
    const cacheDir = env.TDOCS_CACHE_DIR || pathLib.join(configDir, 'cache');
    return {
      configDir,
      configFile: pathLib.join(configDir, 'config.json'),
      cacheDir,
    };
  }

  if (platform === 'win32') {
    const appData = env.APPDATA || pathLib.join(homeDir, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || pathLib.join(homeDir, 'AppData', 'Local');
    const configDir = pathLib.join(appData, 'tdocs');
    return {
      configDir,
      configFile: pathLib.join(configDir, 'config.json'),
      cacheDir: env.TDOCS_CACHE_DIR || pathLib.join(localAppData, 'tdocs', 'cache'),
    };
  }

  const xdgConfig = env.XDG_CONFIG_HOME || pathLib.join(homeDir, '.config');
  const xdgCache = env.XDG_CACHE_HOME || pathLib.join(homeDir, '.cache');
  const configDir = pathLib.join(xdgConfig, 'tdocs');
  return {
    configDir,
    configFile: pathLib.join(configDir, 'config.json'),
    cacheDir: env.TDOCS_CACHE_DIR || pathLib.join(xdgCache, 'tdocs'),
  };
}

export async function loadConfig(paths = getConfigPaths()) {
  try {
    const raw = await fs.readFile(paths.configFile, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      version: parsed.version || 1,
      defaultProfile: parsed.defaultProfile || 'enterprise',
      profiles: parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {},
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        version: 1,
        defaultProfile: 'enterprise',
        profiles: {},
      };
    }
    throw new TdocsError(`Failed to read config at ${paths.configFile}: ${err.message}`, 'CONFIG_ERROR');
  }
}

export async function saveConfig(config, paths = getConfigPaths()) {
  await fs.mkdir(paths.configDir, { recursive: true });
  const payload = `${JSON.stringify(
    {
      version: config.version || 1,
      defaultProfile: config.defaultProfile || 'enterprise',
      profiles: config.profiles || {},
    },
    null,
    2,
  )}\n`;

  const tmpFile = `${paths.configFile}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await fs.chmod(tmpFile, 0o600);
  }
  await fs.rename(tmpFile, paths.configFile);
  if (process.platform !== 'win32') {
    await fs.chmod(paths.configFile, 0o600);
  }
}

export async function setProfileToken({
  profile = 'enterprise',
  token,
  oauth = undefined,
  setDefault = false,
  paths = getConfigPaths(),
}) {
  assertValidProfile(profile);
  const cfg = await loadConfig(paths);
  const existing = cfg.profiles[profile] || {};
  const next = {
    ...existing,
    token: token.trim(),
    updatedAt: new Date().toISOString(),
  };
  if (oauth) {
    next.oauth = oauth;
  } else {
    delete next.oauth;
  }
  cfg.profiles[profile] = next;
  if (setDefault) {
    cfg.defaultProfile = profile;
  }
  await saveConfig(cfg, paths);
  return cfg;
}

export async function clearProfileToken({ profile = 'enterprise', paths = getConfigPaths() }) {
  assertValidProfile(profile);
  const cfg = await loadConfig(paths);
  delete cfg.profiles[profile];
  await saveConfig(cfg, paths);
  return cfg;
}

export async function setDefaultProfile({ profile, paths = getConfigPaths() }) {
  assertValidProfile(profile);
  const cfg = await loadConfig(paths);
  cfg.defaultProfile = profile;
  await saveConfig(cfg, paths);
  return cfg;
}

export function resolveAuth({
  profile = undefined,
  tokenFlag = undefined,
  endpointOverride = undefined,
  env = process.env,
  config = { defaultProfile: 'enterprise', profiles: {} },
} = {}) {
  const activeProfileName = profile || env.TDOCS_PROFILE || config.defaultProfile || 'enterprise';
  const profileDef = assertValidProfile(activeProfileName);
  const stored = (config.profiles && config.profiles[activeProfileName]) || {};

  let token = '';
  let source = 'none';

  if (tokenFlag && String(tokenFlag).trim()) {
    token = String(tokenFlag).trim();
    source = 'flag';
  } else if (env.TDOCS_TOKEN && env.TDOCS_TOKEN.trim()) {
    token = env.TDOCS_TOKEN.trim();
    source = 'env:TDOCS_TOKEN';
  } else if (env.TENCENT_DOCS_TOKEN && env.TENCENT_DOCS_TOKEN.trim()) {
    token = env.TENCENT_DOCS_TOKEN.trim();
    source = 'env:TENCENT_DOCS_TOKEN';
  } else if (stored.token && String(stored.token).trim()) {
    token = String(stored.token).trim();
    source = 'config';
  }

  return {
    profile: activeProfileName,
    label: profileDef.label,
    endpoint: endpointOverride || env.TDOCS_ENDPOINT || profileDef.endpoint,
    discoveryUrl: profileDef.discoveryUrl,
    tokenPortalUrl: profileDef.tokenPortalUrl,
    scopes: profileDef.scopes,
    token,
    source,
    oauth: stored.oauth || null,
  };
}
