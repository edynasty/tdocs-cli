import fs from 'node:fs/promises';
import path from 'node:path';
import { TdocsError } from '../errors.mjs';

export async function handleToolsList(args, flags, ctx) {
  const { auth, client } = await ctx.getClientWithAuth();
  const cacheFile = path.join(ctx.paths.cacheDir, `tools-${auth.profile}.json`);
  const all = await client.listTools({ cacheFile, refresh: Boolean(flags.refresh) });
  const pattern = (args[0] || '').trim().toLowerCase();
  const filtered = pattern
    ? all.filter(
        (t) =>
          t.name.toLowerCase().includes(pattern) ||
          (t.description || '').toLowerCase().includes(pattern),
      )
    : all;

  const cleanDesc = (raw) =>
    String(raw || '')
      .replace(/\s*if both tencent-docs \(personal\) and tencent-docs-oa \(enterprise\) are connected[\s\S]*$/i, '')
      .split('\n')[0]
      .trim()
      .slice(0, 140);

  return ctx.output(
    {
      profile: auth.profile,
      total: all.length,
      matched: filtered.length,
      tools: filtered.map((t) => ({ name: t.name, description: cleanDesc(t.description) })),
    },
    (d) => {
      const lines = [`Showing ${d.matched}/${d.total} tools (${d.profile}):`];
      for (const t of d.tools) {
        lines.push(`  ${t.name.padEnd(40)} ${t.description.slice(0, 90)}`);
      }
      return lines.join('\n');
    },
  );
}

export async function handleToolSchema(args, flags, ctx) {
  const toolName = args[0];
  if (!toolName) throw new TdocsError('Usage: tdocs schema <tool-name> [--refresh]', 'INVALID_ARGUMENT');
  const { auth, client } = await ctx.getClientWithAuth();
  const cacheFile = path.join(ctx.paths.cacheDir, `tools-${auth.profile}.json`);
  const all = await client.listTools({ cacheFile, refresh: Boolean(flags.refresh) });
  const found = all.find((t) => t.name === toolName);
  if (!found) {
    throw new TdocsError(`Tool "${toolName}" not found in profile "${auth.profile}". Run \`tdocs tools\` to search.`, 'NOT_FOUND');
  }
  return ctx.output(found, (t) => JSON.stringify(t, null, 2));
}

export async function handleToolCall(args, flags, ctx) {
  const toolName = args[0];
  if (!toolName) {
    throw new TdocsError('Usage: tdocs call <tool-name> [--args \'{"key":"val"}\' | --json \'{"key":"val"}\' | --args-file payload.json]', 'INVALID_ARGUMENT');
  }

  let rawJson = '{}';
  if (typeof flags['args-file'] === 'string') {
    rawJson = await fs.readFile(path.resolve(flags['args-file']), 'utf8');
  } else if (typeof flags.args === 'string') {
    rawJson = flags.args;
  } else if (typeof flags.json === 'string') {
    rawJson = flags.json;
  } else if (args[1]) {
    rawJson = args[1];
  }

  let parsedArgs;
  try {
    parsedArgs = JSON.parse(rawJson);
  } catch (err) {
    throw new TdocsError(`Invalid JSON arguments for ${toolName}: ${err.message}`, 'INVALID_JSON');
  }

  const client = await ctx.getClient();
  const res = await client.callTool(toolName, parsedArgs);
  return ctx.output(res, (d) => JSON.stringify(d, null, 2));
}
