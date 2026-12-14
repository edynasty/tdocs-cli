import { getConfigPaths, loadConfig, resolveAuth, setProfileToken } from './config.mjs';
import { TdocsError } from './errors.mjs';
import { McpClient } from './mcp.mjs';
import { refreshAccessToken } from './oauth.mjs';
import { handleAuthCommand, handleDoctor, handleWhoami } from './commands/auth.mjs';
import {
  handleCp,
  handleCreate,
  handleExport,
  handleInfo,
  handleLs,
  handleMkdir,
  handleMv,
  handleRead,
  handleRename,
  handleRm,
  handleSearch,
  handleUpdate,
  handleUpload,
} from './commands/files.mjs';
import { handleShareCommand, handleSpaceCommand, handleWikiCommand } from './commands/share.mjs';
import { handleSkillCommand } from './commands/skill.mjs';
import { handleToolCall, handleToolSchema, handleToolsList } from './commands/tools.mjs';

const BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'version',
  'v',
  'all',
  'ai',
  'content',
  'owner',
  'blocks',
  'all-pages',
  'mdx',
  'append',
  'yes',
  'y',
  'recursive',
  'raw',
  'to-smartcanvas',
  'with-attachments',
  'text-only',
  'structure-only',
  'refresh',
  'default',
  'device',
  'force',
  'dry-run',
  'discover',
  'no-discover',
  'asc',
]);

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        if (key === 'json') jsonOutput = true;
        flags[key] = val;
        continue;
      }
      const key = token.slice(2);
      if (key === 'json') {
        jsonOutput = true;
        const next = argv[i + 1];
        if (next && (next.startsWith('{') || next.startsWith('['))) {
          flags.json = next;
          i++;
        } else {
          flags.json = true;
        }
        continue;
      }
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (token.startsWith('-') && token.length === 2) {
      const key = token.slice(1);
      flags[key] = true;
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags, jsonOutput };
}

const HELP_TEXT = `tdocs - Cross-platform CLI for Tencent Docs (Enterprise & Personal)

Usage:
  tdocs <command> [subcommand] [args...] [options]

Auth & Diagnostics:
  tdocs auth login [--profile enterprise|personal] [--device]
  tdocs auth set-token [--profile enterprise|personal] [--token <tok>]
  tdocs auth status | use <profile> | logout
  tdocs whoami
  tdocs doctor

Files & Content:
  tdocs ls [mine|shared|spaces|recent|star|trash|<folder-id-or-url>] [--all]
  tdocs search <query> [--ai] [--content] [--limit 20]
  tdocs info <id-or-url>
  tdocs mkdir <name> [--parent <folder-id>]
  tdocs read <id-or-url> [--page <id>] [--all-pages] [--blocks] [--out <file>]
  tdocs create --title <t> [--type smartcanvas|doc|sheet|smartsheet|slide|mind|flowchart] [--from <file>] [--parent <id>]
  tdocs update <id-or-url> --from <file.md> [--append] [--page <id>]
  tdocs upload <local-file> [--parent <folder-id>] [--to-smartcanvas]
  tdocs export <id-or-url> [--format pdf|docx] [--out <path>]
  tdocs mv <id> <folder-id> | rename <id> <title> | cp <id> [--parent <id>] | rm <id> [--yes]

Team Spaces, Wiki & Sharing:
  tdocs space list | create <name> | members <space-id>
  tdocs wiki list | create <title> | tree <space-id> | search <space-id> <q> | read <space-id> <id...> | rag <space-id> <q>
  tdocs share get <id-or-url>
  tdocs share set <id-or-url> [--enter-rule edit|view|member-review|admin-review|write] [--policy ...] [--role viewer|editor|admin|all] [--watermark on|off] [--download on|off] [--copy on|off] [--print on|off] [--comment on|off]

Project Sync:
  tdocs sync init --dir <dir> --parent <folder-id-or-url>
  tdocs sync status [--dir <dir>]
  tdocs sync push [path] [--dir <dir>] [--force] [--dry-run] [--share <enter-rule>]
  tdocs sync pull [path] [--dir <dir>] [--force] [--dry-run] [--no-discover]

280-Tool MCP Bridge & Skill:
  tdocs tools [pattern] [--refresh]
  tdocs schema <tool-name> [--refresh]
  tdocs call <tool-name> --json '{...}'
  tdocs skill install [--target agents|claude|codex|all|<dir>] | path

Global Options:
  --profile <enterprise|personal>   Target Tencent Docs account profile
  --token <token>                   Override Bearer token for this command
  --json                            Emit structured JSON output
  -h, --help                        Show help
`;

export async function runCli(
  argv,
  {
    env = process.env,
    stdin = process.stdin,
    stdout = (s) => process.stdout.write(s),
    stderr = (s) => process.stderr.write(s),
    syncHandler = null,
  } = {},
) {
  const { positionals, flags, jsonOutput } = parseArgs(argv);
  const cmd = positionals[0];

  if (flags.version || flags.v || cmd === 'version') {
    stdout('0.1.0\n');
    return 0;
  }

  if (!cmd || flags.help || flags.h || cmd === 'help') {
    stdout(HELP_TEXT);
    return 0;
  }

  const paths = getConfigPaths({ env });

  const ctx = {
    env,
    stdin,
    stdout,
    stderr,
    paths,
    jsonOutput,
    output(data, humanFormatter) {
      if (jsonOutput) {
        stdout(`${JSON.stringify(data, null, 2)}\n`);
      } else {
        const text = typeof humanFormatter === 'function' ? humanFormatter(data) : String(data);
        stdout(`${text}\n`);
      }
      return 0;
    },
    async getClientWithAuth() {
      const cfg = await loadConfig(paths);
      const auth = resolveAuth({
        profile: typeof flags.profile === 'string' ? flags.profile : undefined,
        tokenFlag: typeof flags.token === 'string' ? flags.token : undefined,
        env,
        config: cfg,
      });

      const refreshFn = async () => {
        if (!auth.oauth?.refreshToken || !auth.oauth?.tokenEndpoint) return null;
        const refreshed = await refreshAccessToken({
          tokenEndpoint: auth.oauth.tokenEndpoint,
          clientId: auth.oauth.clientId,
          refreshToken: auth.oauth.refreshToken,
        });
        await setProfileToken({
          profile: auth.profile,
          token: refreshed.accessToken,
          oauth: {
            refreshToken: refreshed.refreshToken,
            expiresAt: refreshed.expiresAt,
            clientId: refreshed.clientId,
            tokenEndpoint: refreshed.tokenEndpoint,
          },
          paths,
        });
        auth.token = refreshed.accessToken;
        return refreshed.accessToken;
      };

      // Proactive refresh if OAuth token expires within 60 seconds
      if (
        auth.source === 'config' &&
        auth.oauth?.refreshToken &&
        auth.oauth?.expiresAt &&
        auth.oauth.expiresAt - Date.now() < 60_000
      ) {
        try {
          await refreshFn();
        } catch {
          // Fall back to existing token and let reactive 401 report cleanly
        }
      }

      const client = new McpClient({
        endpoint: auth.endpoint,
        token: auth.token,
        onUnauthorized: auth.source === 'config' ? refreshFn : null,
      });
      return { auth, client };
    },
    async getClient() {
      const { client } = await this.getClientWithAuth();
      return client;
    },
  };

  try {
    const rest = positionals.slice(1);
    switch (cmd) {
      case 'auth':
        return await handleAuthCommand(rest[0], rest.slice(1), flags, ctx);
      case 'whoami':
        return await handleWhoami(ctx);
      case 'doctor':
        return await handleDoctor(ctx);
      case 'ls':
        return await handleLs(rest, flags, ctx);
      case 'search':
        return await handleSearch(rest, flags, ctx);
      case 'info':
        return await handleInfo(rest, flags, ctx);
      case 'mkdir':
        return await handleMkdir(rest, flags, ctx);
      case 'read':
        return await handleRead(rest, flags, ctx);
      case 'create':
        return await handleCreate(rest, flags, ctx);
      case 'update':
        return await handleUpdate(rest, flags, ctx);
      case 'mv':
        return await handleMv(rest, flags, ctx);
      case 'rename':
        return await handleRename(rest, flags, ctx);
      case 'cp':
        return await handleCp(rest, flags, ctx);
      case 'rm':
        return await handleRm(rest, flags, ctx);
      case 'upload':
        return await handleUpload(rest, flags, ctx);
      case 'export':
        return await handleExport(rest, flags, ctx);
      case 'share':
        return await handleShareCommand(rest[0], rest.slice(1), flags, ctx);
      case 'space':
        return await handleSpaceCommand(rest[0], rest.slice(1), flags, ctx);
      case 'wiki':
        return await handleWikiCommand(rest[0], rest.slice(1), flags, ctx);
      case 'tools':
        return await handleToolsList(rest, flags, ctx);
      case 'schema':
        return await handleToolSchema(rest, flags, ctx);
      case 'call':
        return await handleToolCall(rest, flags, ctx);
      case 'skill':
        return await handleSkillCommand(rest[0], rest.slice(1), flags, ctx);
      case 'sync': {
        if (syncHandler) {
          return await syncHandler(rest[0], rest.slice(1), flags, ctx);
        }
        const { handleSyncCommand } = await import('./commands/sync.mjs');
        return await handleSyncCommand(rest[0], rest.slice(1), flags, ctx);
      }
      default:
        throw new TdocsError(`Unknown command "${cmd}". Run \`tdocs --help\` for usage.`, 'UNKNOWN_COMMAND');
    }
  } catch (err) {
    const code = err instanceof TdocsError ? err.code : 'UNEXPECTED_ERROR';
    if (jsonOutput) {
      stdout(
        `${JSON.stringify(
          {
            ok: false,
            code,
            error: err.message || String(err),
            details: err instanceof TdocsError ? err.details : undefined,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      stderr(`Error [${code}]: ${err.message || String(err)}\n`);
    }
    return 1;
  }
}
