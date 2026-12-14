import { TdocsError } from '../errors.mjs';
import { resolveFileId, truncateTitle } from '../resolve.mjs';
import { listFolderFiles } from './files.mjs';

export const ENTER_RULE_MAP = {
  edit: 0,
  'can-edit': 0,
  view: 1,
  'can-view': 1,
  'member-review': 2,
  'admin-review': 3,
  write: 4,
  'can-write': 4,
};

export const POLICY_MAP = {
  private: 0,
  members: 1,
  'public-read': 2,
  'public-write': 3,
  'internal-read': 6,
  'internal-edit': 7,
  'collab-approve': 8,
  'admin-approve': 9,
};

function parseOnOff(val, flagName) {
  if (val === undefined) return undefined;
  if (typeof val === 'boolean') return val;
  const norm = String(val).toLowerCase();
  if (['on', 'true', '1', 'yes', 'allow'].includes(norm)) return true;
  if (['off', 'false', '0', 'no', 'deny'].includes(norm)) return false;
  throw new TdocsError(`Invalid value "${val}" for --${flagName}. Use on|off.`, 'INVALID_ARGUMENT');
}

function parseTargetRoles(roleFlag) {
  if (!roleFlag) return ['viewer', 'editor'];
  const norm = String(roleFlag).toLowerCase();
  if (norm === 'all') return ['viewer', 'editor', 'admin'];
  if (norm === 'non-admin') return ['viewer', 'editor'];
  const roles = norm.split(',').map((s) => s.trim()).filter(Boolean);
  for (const r of roles) {
    if (!['viewer', 'editor', 'admin'].includes(r)) {
      throw new TdocsError(`Unknown role "${r}". Expected viewer, editor, admin, non-admin, or all.`, 'INVALID_ARGUMENT');
    }
  }
  return roles;
}

export async function handleShareCommand(sub, args, flags, ctx) {
  const action = sub || 'get';
  const target = args[0];
  if (!target) {
    throw new TdocsError(
      'Usage: tdocs share <get|set> <id-or-url> [--enter-rule edit|view|member-review|admin-review|write] [--policy ...] [--role viewer|editor|admin|all] [--watermark on|off] [--download on|off] [--copy on|off] [--print on|off] [--comment on|off]',
      'INVALID_ARGUMENT',
    );
  }
  const client = await ctx.getClient();
  const fileId = await resolveFileId(client, target);

  if (action === 'get') {
    const [basic, detailed] = await Promise.all([
      client.callTool('manage.get_privilege', { file_id: fileId }).catch(() => null),
      client.callTool('manage.get_file_privilege', { file_id: fileId }).catch(() => null),
    ]);
    return ctx.output({ file_id: fileId, basic, detailed }, (d) => JSON.stringify(d, null, 2));
  }

  if (action === 'set') {
    const out = { file_id: fileId };

    // 1. Basic access policy / enterprise enter_rule
    const privArgs = { file_id: fileId };
    let hasBasic = false;
    if (flags['enter-rule'] !== undefined) {
      const raw = String(flags['enter-rule']).toLowerCase();
      const val = raw in ENTER_RULE_MAP ? ENTER_RULE_MAP[raw] : Number(raw);
      if (!Number.isInteger(val) || val < 0 || val > 4) {
        throw new TdocsError(`Invalid --enter-rule "${flags['enter-rule']}". Expected: edit, view, member-review, admin-review, write (or 0..4).`, 'INVALID_ARGUMENT');
      }
      privArgs.enter_rule = val;
      hasBasic = true;
    }
    if (flags.policy !== undefined) {
      const raw = String(flags.policy).toLowerCase();
      const val = raw in POLICY_MAP ? POLICY_MAP[raw] : Number(raw);
      if (!Number.isInteger(val)) {
        throw new TdocsError(`Invalid --policy "${flags.policy}".`, 'INVALID_ARGUMENT');
      }
      privArgs.policy = val;
      hasBasic = true;
    }
    if (hasBasic) {
      out.set_privilege = await client.callTool('manage.set_privilege', privArgs);
    }

    // 2. Role-scoped file privilege (read-modify-write so untouched flags and admin are preserved)
    const watermark = parseOnOff(flags.watermark, 'watermark');
    const canDownload = parseOnOff(flags.download, 'download');
    const canCopy = parseOnOff(flags.copy, 'copy');
    const canPrint = parseOnOff(flags.print, 'print');
    const canComment = parseOnOff(flags.comment, 'comment');
    const canDuplicate = parseOnOff(flags.duplicate, 'duplicate');

    const hasRoleChanges = [canDownload, canCopy, canPrint, canComment, canDuplicate].some((v) => v !== undefined);
    if (watermark !== undefined || hasRoleChanges) {
      const current = await client.callTool('manage.get_file_privilege', { file_id: fileId });
      const nextPrivilege = structuredClone(current.privilege || {});

      if (watermark !== undefined) {
        nextPrivilege.watermark_enabled = watermark;
      }

      if (hasRoleChanges) {
        const targetRoles = parseTargetRoles(flags.role);
        for (const role of targetRoles) {
          const roleObj = { ...(nextPrivilege[role] || {}) };
          if (canDownload !== undefined) roleObj.can_download = canDownload;
          if (canCopy !== undefined) roleObj.can_copy = canCopy;
          if (canPrint !== undefined) roleObj.can_print = canPrint;
          if (canComment !== undefined) roleObj.can_comment = canComment;
          if (canDuplicate !== undefined) roleObj.can_create_duplicate = canDuplicate;
          nextPrivilege[role] = roleObj;
        }
      }

      out.set_file_privilege = await client.callTool('manage.set_file_privilege', {
        file_id: fileId,
        privilege: nextPrivilege,
      });
    }

    if (!hasBasic && watermark === undefined && !hasRoleChanges) {
      throw new TdocsError('No privilege flags specified. Pass at least one of --enter-rule, --policy, --watermark, --download, --copy, --print, --comment, --duplicate.', 'INVALID_ARGUMENT');
    }

    return ctx.output(out, () => `Updated sharing permissions for ${fileId}.`);
  }

  throw new TdocsError(`Unknown share subcommand: ${action}`, 'INVALID_ARGUMENT');
}

export async function handleSpaceCommand(sub, args, flags, ctx) {
  const action = sub || 'list';
  const client = await ctx.getClient();

  if (action === 'list') {
    const out = await listFolderFiles(client, { listType: 5, all: true });
    return ctx.output({ spaces: out.files }, (d) => {
      if (!d.spaces.length) return '(no shared spaces)';
      return d.spaces.map((s) => `${String(s.file_id || '').padEnd(23)} ${s.title || s.name || ''}  ${s.doc_url || ''}`).join('\n');
    });
  }

  if (action === 'create') {
    const name = args.join(' ').trim() || flags.name;
    if (!name) throw new TdocsError('Usage: tdocs space create <name>', 'INVALID_ARGUMENT');
    const res = await client.callTool('collaboration.create_space', { name: truncateTitle(name, 36) });
    return ctx.output(res, (d) => `Created shared space "${name}" (space_id=${d.space_id})`);
  }

  if (action === 'members') {
    const target = args[0];
    if (!target) throw new TdocsError('Usage: tdocs space members <space-id-or-url>', 'INVALID_ARGUMENT');
    const spaceId = await resolveFileId(client, target);
    const res = await client.callTool('collaboration.list_members', { space_id: spaceId });
    return ctx.output(res, (d) => {
      const members = d.members || [];
      if (!members.length) return '(no members returned)';
      return members
        .map((m) => {
          const name = m.display_name || m.name || m.nick || m.id || '';
          const kind = m.type === 13 ? 'org' : m.type === 14 ? 'user' : String(m.type || '');
          const role = m.is_creator ? 'creator/admin' : m.is_admin ? 'admin' : m.role || 'member';
          return `${name} (${role}${kind ? `, ${kind}` : ''}) [${m.id || ''}]`;
        })
        .join('\n');
    });
  }

  throw new TdocsError(`Unknown space subcommand: ${action}. Expected list|create|members`, 'INVALID_ARGUMENT');
}

export async function handleWikiCommand(sub, args, flags, ctx) {
  const action = sub || 'list';
  const client = await ctx.getClient();

  if (action === 'list') {
    const res = await client.callTool('space.query_space_list', {
      order_by: Number(flags['order-by'] || 2),
      num: Number(flags.page || 0),
      query_by: Number(flags['query-by'] || 0),
      descending: flags.asc ? false : true,
    });
    return ctx.output(res, (d) => {
      const spaces = d.spaces || [];
      if (!spaces.length) return '(no knowledge base spaces)';
      return spaces.map((s) => `${String(s.space_id || '').padEnd(23)} ${s.title || ''}`).join('\n');
    });
  }

  if (action === 'create') {
    const title = args[0] || flags.title;
    if (!title) throw new TdocsError('Usage: tdocs wiki create <title> [--desc <description>]', 'INVALID_ARGUMENT');
    const req = { title: truncateTitle(title, 36) };
    if (flags.desc) req.description = flags.desc;
    const res = await client.callTool('space.create_space', req);
    return ctx.output(res, (d) => `Created knowledge base "${req.title}" (space_id=${d.space_id})`);
  }

  if (action === 'tree') {
    const spaceId = args[0];
    if (!spaceId) throw new TdocsError('Usage: tdocs wiki tree <space-id> [--parent <node-id>]', 'INVALID_ARGUMENT');
    const req = { space_id: spaceId, num: Number(flags.page || 0) };
    if (flags.parent) req.parent_id = flags.parent;
    const res = await client.callTool('space.query_space_node', req);
    return ctx.output(res, (d) => JSON.stringify(d.children || [], null, 2));
  }

  if (action === 'search') {
    const [spaceId, ...qParts] = args;
    const keyword = qParts.join(' ').trim() || flags.query;
    if (!spaceId || !keyword) throw new TdocsError('Usage: tdocs wiki search <space-id> <keyword>', 'INVALID_ARGUMENT');
    const res = await client.callTool('space.search_file', { space_id: spaceId, keyword });
    return ctx.output(res, (d) => JSON.stringify(d.files || [], null, 2));
  }

  if (action === 'read') {
    const [spaceId, ...fileIds] = args;
    if (!spaceId || fileIds.length === 0) throw new TdocsError('Usage: tdocs wiki read <space-id> <file-id...>', 'INVALID_ARGUMENT');
    const res = await client.callTool('space.read_file', { space_id: spaceId, file_ids: fileIds });
    return ctx.output(res, (d) => JSON.stringify(d.files || [], null, 2));
  }

  if (action === 'rag') {
    const [spaceId, ...qParts] = args;
    const query = qParts.join(' ').trim() || flags.query;
    if (!spaceId || !query) throw new TdocsError('Usage: tdocs wiki rag <space-id> <query>', 'INVALID_ARGUMENT');
    const res = await client.callTool('space.vector_search', { space_id: spaceId, queries: [query] });
    return ctx.output(res, (d) => JSON.stringify(d.results || [], null, 2));
  }

  throw new TdocsError(`Unknown wiki subcommand: ${action}. Expected list|create|tree|search|read|rag`, 'INVALID_ARGUMENT');
}
