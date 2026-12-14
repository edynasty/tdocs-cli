import { TdocsError } from '../errors.mjs';
import { resolveFileId } from '../resolve.mjs';
import { syncInit, syncPull, syncPush, syncStatus } from '../sync.mjs';

export async function handleSyncCommand(sub, args, flags, ctx) {
  const action = sub || 'status';
  const dir = typeof flags.dir === 'string' ? flags.dir : '.';

  if (action === 'init') {
    const parentInput = flags.parent || args[0];
    if (!parentInput) {
      throw new TdocsError('Usage: tdocs sync init --dir <dir> --parent <folder-id-or-url>', 'INVALID_ARGUMENT');
    }
    const { auth, client } = await ctx.getClientWithAuth();
    const parentId = await resolveFileId(client, parentInput);
    const parentUrl = /^https?:\/\//i.test(parentInput) ? parentInput : '';
    const res = await syncInit({ dir, parentId, profile: auth.profile, parentUrl });
    return ctx.output(
      { ok: true, rootDir: res.rootDir, manifestPath: res.manifestPath, parentId, profile: auth.profile },
      (d) => `Initialized sync in ${d.rootDir} -> folder ${d.parentId} (${d.profile}).`,
    );
  }

  if (action === 'status') {
    const st = await syncStatus({ dir });
    return ctx.output(st, (d) => {
      const lines = [
        `Sync root:  ${d.rootDir}`,
        `Target:     ${d.parentId} (${d.profile})`,
        `Tracked:    ${d.trackedCount} files (${d.cleanLocal.length} clean, ${d.modifiedLocal.length} modified, ${d.missingLocal.length} missing locally)`,
      ];
      if (d.modifiedLocal.length) lines.push(`Modified:\n  ${d.modifiedLocal.join('\n  ')}`);
      if (d.untrackedLocal.length) lines.push(`Untracked local:\n  ${d.untrackedLocal.join('\n  ')}`);
      if (d.missingLocal.length) lines.push(`Missing local:\n  ${d.missingLocal.join('\n  ')}`);
      return lines.join('\n');
    });
  }

  if (action === 'push') {
    const client = await ctx.getClient();
    const res = await syncPush(client, {
      dir,
      targetPath: args[0],
      force: Boolean(flags.force),
      dryRun: Boolean(flags['dry-run']),
      shareEnterRule: typeof flags.share === 'string' ? flags.share : undefined,
    });
    const code = res.conflicts.length > 0 ? 1 : 0;
    ctx.output(res, (d) => {
      const lines = [
        `${d.dryRun ? '[DRY-RUN] ' : ''}Sync push complete: created=${d.created.length}, updated=${d.updated.length}, skipped=${d.skipped.length}, conflicts=${d.conflicts.length}`,
      ];
      for (const c of d.created) lines.push(`  + ${c.relPath} ${c.url || c.fileId || ''}`.trim());
      for (const u of d.updated) lines.push(`  ~ ${u.relPath} ${u.url || u.fileId || ''}`.trim());
      for (const cf of d.conflicts) lines.push(`  ! CONFLICT ${cf.relPath}: ${cf.reason}`);
      for (const w of d.warnings) lines.push(`  WARN ${w}`);
      return lines.join('\n');
    });
    return code;
  }

  if (action === 'pull') {
    const client = await ctx.getClient();
    const discover = flags['no-discover'] ? false : true;
    const res = await syncPull(client, {
      dir,
      targetPath: args[0],
      force: Boolean(flags.force),
      dryRun: Boolean(flags['dry-run']),
      discover,
    });
    const code = res.conflicts.length > 0 ? 1 : 0;
    ctx.output(res, (d) => {
      const lines = [
        `${d.dryRun ? '[DRY-RUN] ' : ''}Sync pull complete: updated=${d.updated.length}, discovered=${d.discovered.length}, skipped=${d.skipped.length}, conflicts=${d.conflicts.length}`,
      ];
      for (const u of d.updated) lines.push(`  ~ ${u.relPath}`);
      for (const n of d.discovered) lines.push(`  + ${n.relPath} (${n.kind})`);
      for (const r of d.remoteLinks) lines.push(`  LINK ${r.title}: ${r.url} (${r.note})`);
      for (const cf of d.conflicts) lines.push(`  ! CONFLICT ${cf.relPath}: ${cf.reason}`);
      for (const w of d.warnings) lines.push(`  WARN ${w}`);
      return lines.join('\n');
    });
    return code;
  }

  throw new TdocsError(`Unknown sync subcommand: ${action}. Expected init|status|push|pull`, 'INVALID_ARGUMENT');
}
