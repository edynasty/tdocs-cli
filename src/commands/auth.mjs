import {
  PROFILES,
  assertValidProfile,
  clearProfileToken,
  loadConfig,
  resolveAuth,
  setDefaultProfile,
  setProfileToken,
} from '../config.mjs';
import { TdocsAuthError, TdocsError, maskToken } from '../errors.mjs';
import { runDeviceCodeLogin, runLoopbackLogin } from '../oauth.mjs';

async function readStdinText(stdin = process.stdin) {
  if (stdin.isTTY) return '';
  let out = '';
  for await (const chunk of stdin) {
    out += chunk.toString('utf8');
  }
  return out.trim();
}

export async function handleAuthCommand(sub, args, flags, ctx) {
  const action = sub || 'status';
  const profileName = flags.profile || (await loadConfig(ctx.paths)).defaultProfile || 'enterprise';

  if (action === 'status') {
    const cfg = await loadConfig(ctx.paths);
    const profiles = {};
    for (const key of Object.keys(PROFILES)) {
      const resolved = resolveAuth({ profile: key, env: ctx.env, config: cfg });
      profiles[key] = {
        active: cfg.defaultProfile === key,
        endpoint: resolved.endpoint,
        configured: Boolean(resolved.token),
        source: resolved.source,
        tokenMasked: maskToken(resolved.token),
        hasRefreshToken: Boolean(resolved.oauth?.refreshToken),
        expiresAt: resolved.oauth?.expiresAt ? new Date(resolved.oauth.expiresAt).toISOString() : null,
      };
    }
    return ctx.output({
      defaultProfile: cfg.defaultProfile,
      configFile: ctx.paths.configFile,
      profiles,
    }, (d) => {
      const lines = [`Config: ${d.configFile}`, `Default profile: ${d.defaultProfile}`];
      for (const [k, v] of Object.entries(d.profiles)) {
        const mark = v.active ? '*' : ' ';
        const st = v.configured ? `${v.tokenMasked} (${v.source})` : 'not configured';
        lines.push(`${mark} ${k.padEnd(11)} ${st}  ${v.endpoint}`);
      }
      return lines.join('\n');
    });
  }

  if (action === 'use') {
    const target = args[0] || flags.profile;
    if (!target) {
      throw new TdocsError('Usage: tdocs auth use <enterprise|personal>', 'INVALID_ARGUMENT');
    }
    assertValidProfile(target);
    await setDefaultProfile({ profile: target, paths: ctx.paths });
    return ctx.output({ ok: true, defaultProfile: target }, () => `Default profile set to "${target}".`);
  }

  if (action === 'logout') {
    const target = flags.profile || args[0] || profileName;
    await clearProfileToken({ profile: target, paths: ctx.paths });
    return ctx.output({ ok: true, profile: target, cleared: true }, () => `Cleared credentials for profile "${target}".`);
  }

  if (action === 'set-token') {
    const target = flags.profile || profileName;
    assertValidProfile(target);
    let token = typeof flags.token === 'string' ? flags.token.trim() : '';
    if (!token && args[0]) token = String(args[0]).trim();
    if (!token) token = await readStdinText(ctx.stdin);
    if (!token) {
      throw new TdocsAuthError(
        `No token provided. Pipe via stdin (echo "<token>" | tdocs auth set-token --profile ${target}) or pass --token.`,
      );
    }
    await setProfileToken({
      profile: target,
      token,
      setDefault: Boolean(flags.default),
      paths: ctx.paths,
    });
    return ctx.output(
      {
        ok: true,
        profile: target,
        tokenMasked: maskToken(token),
        configFile: ctx.paths.configFile,
      },
      (d) => `Saved token ${d.tokenMasked} for profile "${d.profile}" in ${d.configFile}.`,
    );
  }

  if (action === 'login') {
    const target = flags.profile || profileName;
    const profileDef = assertValidProfile(target);
    const useDevice = Boolean(flags.device);

    const tokenResult = useDevice
      ? await runDeviceCodeLogin({
          discoveryUrl: profileDef.discoveryUrl,
          scopes: profileDef.scopes,
          onPrompt: (info) => {
            ctx.stderr(
              `Open ${info.verification_uri_complete || info.verification_uri} and enter code: ${info.user_code}\n`,
            );
          },
        })
      : await runLoopbackLogin({
          discoveryUrl: profileDef.discoveryUrl,
          scopes: profileDef.scopes,
          onAuthUrl: (url) => {
            ctx.stderr(`Opening browser for Tencent Docs (${target}) login...\nIf it does not open automatically, visit:\n${url}\n`);
          },
        });

    await setProfileToken({
      profile: target,
      token: tokenResult.accessToken,
      oauth: {
        refreshToken: tokenResult.refreshToken,
        expiresAt: tokenResult.expiresAt,
        clientId: tokenResult.clientId,
        tokenEndpoint: tokenResult.tokenEndpoint,
      },
      setDefault: Boolean(flags.default),
      paths: ctx.paths,
    });

    return ctx.output(
      {
        ok: true,
        profile: target,
        tokenMasked: maskToken(tokenResult.accessToken),
        hasRefreshToken: Boolean(tokenResult.refreshToken),
        expiresAt: new Date(tokenResult.expiresAt).toISOString(),
      },
      (d) => `Logged in to "${d.profile}" (${d.tokenMasked}).`,
    );
  }

  throw new TdocsError(`Unknown auth subcommand: ${action}`, 'INVALID_ARGUMENT');
}

export async function handleWhoami(ctx) {
  const client = await ctx.getClient();
  const user = await client.callTool('manage.get_user_info', {});
  return ctx.output(user, (u) => `${u.nick || 'Unknown'} (user_id=${u.user_id || ''})`);
}

export async function handleDoctor(ctx) {
  const { auth, client } = await ctx.getClientWithAuth();
  const init = await client.initialize();
  const user = await client.callTool('manage.get_user_info', {});
  return ctx.output(
    {
      ok: true,
      profile: auth.profile,
      endpoint: auth.endpoint,
      tokenSource: auth.source,
      tokenMasked: maskToken(auth.token),
      serverInfo: init?.serverInfo || null,
      protocolVersion: init?.protocolVersion || null,
      user: {
        nick: user.nick || '',
        user_id: user.user_id || '',
      },
      configFile: ctx.paths.configFile,
    },
    (d) => [
      `Status:   OK`,
      `Profile:  ${d.profile} (${d.endpoint})`,
      `Auth:     ${d.tokenMasked} via ${d.tokenSource}`,
      `Server:   ${d.serverInfo?.name || 'unknown'} ${d.serverInfo?.version || ''}`.trim(),
      `User:     ${d.user.nick} (${d.user.user_id})`,
      `Config:   ${d.configFile}`,
    ].join('\n'),
  );
}
