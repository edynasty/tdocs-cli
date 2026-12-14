import fs from 'node:fs/promises';
import path from 'node:path';
import { TdocsError } from '../errors.mjs';
import { assertNoUnsupportedTags, prepareMarkdownForSmartCanvas } from '../markdown.mjs';
import { resolveFileId, truncateTitle } from '../resolve.mjs';
import { exportRemoteFile, uploadLocalFile } from '../transfer.mjs';

const LIST_ALIASES = {
  mine: 1,
  recent: 2,
  star: 3,
  trash: 4,
  spaces: 5,
  shared: 6,
};

const FILE_TYPE_ENUM = {
  doc: 1,
  sheet: 2,
  slide: 3,
  form: 4,
  pdf: 5,
  mind: 6,
  flowchart: 7,
  smartcanvas: 8,
  smartsheet: 9,
  folder: 10,
  board: 11,
};

const FILE_TYPE_NAMES = {
  1: 'doc',
  2: 'sheet',
  3: 'slide',
  4: 'form',
  5: 'pdf',
  6: 'mind',
  7: 'flowchart',
  8: 'smartcanvas',
  9: 'smartsheet',
  10: 'folder',
  11: 'board',
  12: 'link',
};

function formatFileTable(files) {
  if (!files || files.length === 0) return '(empty)';
  const lines = ['FILE_ID                 TYPE         TITLE'];
  for (const f of files) {
    const id = String(f.file_id || f.id || '').padEnd(23);
    const type = String(FILE_TYPE_NAMES[f.type] || f.file_type || f.ext || f.type || '').padEnd(12);
    const title = f.title || f.name || '';
    lines.push(`${id} ${type} ${title}`);
  }
  return lines.join('\n');
}

export async function listFolderFiles(client, { listType = 1, parentId = undefined, all = false, count = 20, offset = 0 } = {}) {
  const allFiles = [];
  let curOffset = Number(offset) || 0;
  let finish = false;
  let lastMeta = {};

  for (let page = 0; page < 200; page++) {
    const req = { list_type: listType, count: Math.min(20, Number(count) || 20), offset: curOffset };
    if (parentId && listType === 1) req.parent_id = parentId;
    const res = await client.callTool('manage.list_file', req);
    lastMeta = res;
    const batch = Array.isArray(res.files) ? res.files : [];
    allFiles.push(...batch);
    finish = Boolean(res.finish) || batch.length === 0;
    if (!all || finish) break;
    curOffset += batch.length;
  }

  return {
    files: allFiles,
    finish,
    user_space: lastMeta.user_space || null,
  };
}

export async function readSmartCanvasPage(client, { fileId, pageId = undefined, format = 'mdx' }) {
  const chunks = [];
  const blocks = [];
  let nextToken = '';

  for (let page = 0; page < 200; page++) {
    const args = { file_id: fileId, format, size: 20 };
    if (pageId) args.page_id = pageId;
    if (nextToken) args.next_token = nextToken;
    const res = await client.callTool('smartcanvas.read', args);
    if (format === 'blocks') {
      if (Array.isArray(res.blocks)) blocks.push(...res.blocks);
    } else if (typeof res.content === 'string') {
      chunks.push(res.content);
    }
    if (res.next_token) {
      nextToken = res.next_token;
    } else {
      break;
    }
  }

  return format === 'blocks' ? { blocks } : { content: chunks.join('') };
}

function flattenPageTree(pages, out = []) {
  if (!Array.isArray(pages)) return out;
  for (const p of pages) {
    if (p && (p.page_id || p.id)) {
      out.push({ page_id: p.page_id || p.id, title: p.title || '' });
    }
    if (Array.isArray(p?.children)) {
      flattenPageTree(p.children, out);
    }
  }
  return out;
}

export async function createSmartCanvasWithFallback(
  client,
  { title, content, parentId = undefined, contentFormat = 'markdown', baseDir = process.cwd() },
) {
  const prepared = await prepareMarkdownForSmartCanvas(content, {
    baseDir,
    uploadImage: async ({ fileName, base64 }) => {
      const up = await client.callTool('manage.upload_image', {
        file_name: fileName,
        image_base64: base64,
      });
      return up.image_id;
    },
  });

  const safeTitle = truncateTitle(title, 36);
  const createArgs = {
    title: safeTitle,
    mdx: prepared.content,
    content_format: contentFormat,
  };
  if (parentId) createArgs.parent_id = parentId;

  try {
    const created = await client.callTool('smartcanvas.create_smartcanvas_by_mdx', createArgs);
    return {
      file_id: created.file_id,
      url: created.url || '',
      title: safeTitle,
      fallbackUsed: false,
      uploadedImages: prepared.uploadedImages,
      warnings: prepared.warnings,
    };
  } catch (err) {
    if (!parentId) throw err;
    // Shared-space parent fallback: manage.create_file(type=8) + smartcanvas.overwrite_page
    const fileRes = await client.callTool('manage.create_file', {
      type: 8,
      title: safeTitle,
      parent_id: parentId,
    });
    if (prepared.content.trim()) {
      await client.callTool('smartcanvas.overwrite_page', {
        file_id: fileRes.file_id,
        content: prepared.content,
      });
    }
    return {
      file_id: fileRes.file_id,
      url: fileRes.doc_url || '',
      title: safeTitle,
      fallbackUsed: true,
      uploadedImages: prepared.uploadedImages,
      warnings: prepared.warnings,
    };
  }
}

export async function handleLs(args, flags, ctx) {
  const client = await ctx.getClient();
  const target = args[0] || 'mine';
  let listType = 1;
  let parentId = flags.parent || undefined;

  if (LIST_ALIASES[target]) {
    listType = LIST_ALIASES[target];
  } else {
    listType = 1;
    parentId = await resolveFileId(client, target);
  }

  const out = await listFolderFiles(client, {
    listType,
    parentId,
    all: Boolean(flags.all),
    count: flags.count ? Number(flags.count) : 20,
    offset: flags.offset ? Number(flags.offset) : 0,
  });

  return ctx.output({ listType, parentId: parentId || null, ...out }, (d) => formatFileTable(d.files));
}

export async function handleSearch(args, flags, ctx) {
  const query = args.join(' ').trim() || flags.query;
  if (!query) {
    throw new TdocsError('Usage: tdocs search <query> [--ai] [--content] [--limit 20]', 'INVALID_ARGUMENT');
  }
  const client = await ctx.getClient();

  if (flags.ai) {
    const res = await client.callTool('manage.ai_search_file', {
      query,
      need_segments: true,
    });
    return ctx.output(res, (d) => {
      const items = d.search_results || [];
      if (items.length === 0) return '(no AI search results)';
      return items
        .map((it) => `${it.file_id || ''}  ${it.title || it.name || ''}  ${it.url || ''}`.trim())
        .join('\n');
    });
  }

  const tagType = flags.content ? 3 : flags.owner ? 2 : 1;
  const size = Math.max(1, Number(flags.limit || 20));
  const res = await client.callTool('manage.search_file', {
    pattern: query,
    tag_info: { tag_type: tagType, from: Number(flags.offset || 0), size },
    sort_rules: { sort_by: 1, asc: false },
  });
  return ctx.output(res, (d) => formatFileTable(d.result || []));
}

export async function handleInfo(args, flags, ctx) {
  const target = args[0];
  if (!target) throw new TdocsError('Usage: tdocs info <id-or-url>', 'INVALID_ARGUMENT');
  const client = await ctx.getClient();
  const isUrl = /^https?:\/\//i.test(target.trim());
  const req = isUrl
    ? { url: target.trim(), need_policy: true, need_collaboration_space_info: true }
    : { file_id: target.trim(), need_policy: true, need_collaboration_space_info: true };
  const res = await client.callTool('manage.query_file_info', req);
  return ctx.output(res, (d) => {
    const f = d.file || d;
    return [
      `ID:    ${f.file_id || ''}`,
      `Title: ${f.title || f.name || ''}`,
      `Type:  ${FILE_TYPE_NAMES[f.type] || f.type || ''}`,
      `URL:   ${f.doc_url || f.url || ''}`,
    ].join('\n');
  });
}

export async function handleMkdir(args, flags, ctx) {
  const name = args[0] || flags.title;
  if (!name) throw new TdocsError('Usage: tdocs mkdir <name> [--parent <id-or-url>]', 'INVALID_ARGUMENT');
  const client = await ctx.getClient();
  const req = { type: 10, title: truncateTitle(name, 36) };
  if (flags.parent) req.parent_id = await resolveFileId(client, flags.parent);
  if (flags.space) req.space_id = await resolveFileId(client, flags.space);
  const res = await client.callTool('manage.create_file', req);
  return ctx.output(res, (d) => `Created folder "${d.name || req.title}" (${d.file_id}) ${d.doc_url || ''}`.trim());
}

export async function handleRead(args, flags, ctx) {
  const target = args[0];
  if (!target) throw new TdocsError('Usage: tdocs read <id-or-url> [--page <id>] [--all-pages] [--blocks] [--out <file>]', 'INVALID_ARGUMENT');
  const client = await ctx.getClient();
  const fileId = await resolveFileId(client, target);
  const format = flags.blocks ? 'blocks' : 'mdx';

  let payload;
  if (flags['all-pages'] && format === 'mdx') {
    const tree = await client.callTool('smartcanvas.get_page_tree', { file_id: fileId });
    const pages = flattenPageTree(tree.pages || []);
    const sections = [];
    for (const p of pages) {
      const pageRes = await readSmartCanvasPage(client, { fileId, pageId: p.page_id, format: 'mdx' });
      sections.push(`<!-- page: ${p.page_id} | ${p.title} -->\n${pageRes.content}`);
    }
    payload = { file_id: fileId, pages: pages.length, content: sections.join('\n\n') };
  } else {
    try {
      const sc = await readSmartCanvasPage(client, { fileId, pageId: flags.page, format });
      payload = { file_id: fileId, format, ...sc };
    } catch (err) {
      if (format === 'blocks' || flags.page) throw err;
      // Fallback for non-SmartCanvas documents (classic doc/sheet/etc.)
      const generic = await client.callTool('manage.get_content', { file_id: fileId });
      payload = { file_id: fileId, format: 'text', title: generic.title || '', content: generic.content || '' };
    }
  }

  if (flags.out && typeof payload.content === 'string') {
    const absOut = path.resolve(flags.out);
    await fs.mkdir(path.dirname(absOut), { recursive: true });
    await fs.writeFile(absOut, payload.content, 'utf8');
    payload.outPath = absOut;
  }

  return ctx.output(payload, (d) => {
    if (d.outPath) return `Saved content of ${d.file_id} to ${d.outPath}`;
    if (d.blocks) return JSON.stringify(d.blocks, null, 2);
    return d.content || '';
  });
}

export async function handleCreate(args, flags, ctx) {
  const client = await ctx.getClient();
  const type = String(flags.type || 'smartcanvas').toLowerCase();
  const fromPath = flags.from;
  let content = typeof flags.content === 'string' ? flags.content : '';
  let baseDir = process.cwd();

  if (fromPath) {
    const absFrom = path.resolve(fromPath);
    content = await fs.readFile(absFrom, 'utf8');
    baseDir = path.dirname(absFrom);
  }

  const title = flags.title || args[0] || (fromPath ? path.basename(fromPath, path.extname(fromPath)) : '');
  if (!title) {
    throw new TdocsError('Usage: tdocs create --title <title> [--type smartcanvas|doc|sheet|smartsheet|slide|mind|flowchart] [--from <file>] [--parent <id>]', 'INVALID_ARGUMENT');
  }
  const parentId = flags.parent ? await resolveFileId(client, flags.parent) : undefined;

  let res;
  if (type === 'smartcanvas' && content) {
    res = await createSmartCanvasWithFallback(client, {
      title,
      content,
      parentId,
      contentFormat: flags.mdx ? 'mdx' : 'markdown',
      baseDir,
    });
  } else if (type === 'doc' && content) {
    const docArgs = {
      title: truncateTitle(title, 36),
      base64_markdown: Buffer.from(content, 'utf8').toString('base64'),
    };
    if (parentId) docArgs.parent_id = parentId;
    res = await client.callTool('doc.create_with_markdown', docArgs);
  } else if (type === 'mind' && content) {
    const mindArgs = { title: truncateTitle(title, 36), markdown: content };
    if (parentId) mindArgs.parent_id = parentId;
    res = await client.callTool('mind.create_by_markdown', mindArgs);
  } else if (type === 'flowchart' && content) {
    const fcArgs = { title: truncateTitle(title, 36), mermaid: content };
    if (parentId) fcArgs.parent_id = parentId;
    res = await client.callTool('flowchart.create_by_mermaid', fcArgs);
  } else {
    const numericType = FILE_TYPE_ENUM[type];
    if (!numericType) {
      throw new TdocsError(`Unknown document type "${type}". Supported: ${Object.keys(FILE_TYPE_ENUM).join(', ')}`, 'INVALID_ARGUMENT');
    }
    const req = { type: numericType, title: truncateTitle(title, 36) };
    if (parentId) req.parent_id = parentId;
    if (flags.space) req.space_id = await resolveFileId(client, flags.space);
    res = await client.callTool('manage.create_file', req);
  }

  return ctx.output(res, (d) => `Created ${type}: ${d.file_id || d.data?.file_id || ''} ${d.url || d.doc_url || ''}`.trim());
}

export async function handleUpdate(args, flags, ctx) {
  const target = args[0];
  if (!target) {
    throw new TdocsError('Usage: tdocs update <id-or-url> --from <file.md> [--append] [--page <page-id>]', 'INVALID_ARGUMENT');
  }
  const fromPath = flags.from;
  let content = typeof flags.content === 'string' ? flags.content : '';
  let baseDir = process.cwd();
  if (fromPath) {
    const absFrom = path.resolve(fromPath);
    content = await fs.readFile(absFrom, 'utf8');
    baseDir = path.dirname(absFrom);
  }
  if (!content) {
    throw new TdocsError('Provide content via --from <file.md> or --content "<markdown>"', 'INVALID_ARGUMENT');
  }

  assertNoUnsupportedTags(content);
  const client = await ctx.getClient();
  const fileId = await resolveFileId(client, target);
  const prepared = await prepareMarkdownForSmartCanvas(content, {
    baseDir,
    uploadImage: async ({ fileName, base64 }) => {
      const up = await client.callTool('manage.upload_image', { file_name: fileName, image_base64: base64 });
      return up.image_id;
    },
  });

  let res;
  if (flags.append) {
    const editArgs = { file_id: fileId, action: 2, content: prepared.content };
    if (flags.page) editArgs.page_id = flags.page;
    res = await client.callTool('smartcanvas.edit', editArgs);
  } else {
    const owArgs = { file_id: fileId, content: prepared.content };
    if (flags.page) owArgs.page_id = flags.page;
    res = await client.callTool('smartcanvas.overwrite_page', owArgs);
  }

  return ctx.output(
    { file_id: fileId, mode: flags.append ? 'append' : 'overwrite', ...res, warnings: prepared.warnings },
    (d) => `Updated ${d.file_id} (${d.mode}).`,
  );
}

export async function handleMv(args, flags, ctx) {
  const [src, dst] = args;
  if (!src || !dst) throw new TdocsError('Usage: tdocs mv <id-or-url> <target-folder-id-or-url>', 'INVALID_ARGUMENT');
  const client = await ctx.getClient();
  const fileId = await resolveFileId(client, src);
  const targetFolderId = await resolveFileId(client, dst);
  const res = await client.callTool('manage.move_file', { file_id: fileId, target_folder_id: targetFolderId });
  return ctx.output({ ok: true, file_id: fileId, target_folder_id: targetFolderId, ...res }, () => `Moved ${fileId} -> ${targetFolderId}`);
}

export async function handleRename(args, flags, ctx) {
  const [src, ...rest] = args;
  const newTitle = rest.join(' ').trim() || flags.title;
  if (!src || !newTitle) throw new TdocsError('Usage: tdocs rename <id-or-url> <new-title>', 'INVALID_ARGUMENT');
  const client = await ctx.getClient();
  const fileId = await resolveFileId(client, src);
  const safeTitle = truncateTitle(newTitle, 36);
  const res = await client.callTool('manage.rename_file_title', { file_id: fileId, title: safeTitle });
  return ctx.output({ ok: true, file_id: fileId, title: safeTitle, ...res }, () => `Renamed ${fileId} -> "${safeTitle}"`);
}

export async function handleCp(args, flags, ctx) {
  const src = args[0];
  if (!src) throw new TdocsError('Usage: tdocs cp <id-or-url> [--parent <folder-id>] [--title <new-title>]', 'INVALID_ARGUMENT');
  const client = await ctx.getClient();
  const fileId = await resolveFileId(client, src);
  const req = { file_id: fileId };
  if (flags.parent) req.parent_id = await resolveFileId(client, flags.parent);
  if (flags.title) req.title = truncateTitle(flags.title, 36);
  if (flags['structure-only']) req.structure_only = true;
  const res = await client.callTool('manage.copy_file', req);
  return ctx.output(res, (d) => `Copied ${fileId} -> ${d.file_info?.file_id || ''}`);
}

export async function handleRm(args, flags, ctx) {
  const target = args[0];
  if (!target) throw new TdocsError('Usage: tdocs rm <id-or-url> [--yes] [--recursive]', 'INVALID_ARGUMENT');
  const client = await ctx.getClient();
  const fileId = await resolveFileId(client, target);

  if (!flags.yes) {
    let title = '';
    try {
      const info = await client.callTool('manage.query_file_info', { file_id: fileId });
      title = info?.file?.title || '';
    } catch {
      // Ignore info lookup errors during dry-run
    }
    return ctx.output(
      {
        dryRun: true,
        deleted: false,
        file_id: fileId,
        title,
        message: 'Dry-run preview. Re-run with --yes to delete.',
      },
      (d) => `[DRY-RUN] Would delete ${d.file_id}${d.title ? ` ("${d.title}")` : ''}. Pass --yes to confirm.`,
    );
  }

  const deleteType = Number(flags['delete-type'] || 1);
  const removeType = flags.recursive ? 2 : 1;
  const res = await client.callTool('manage.delete_file', {
    file_id: fileId,
    delete_type: deleteType,
    remove_type: removeType,
  });
  return ctx.output({ dryRun: false, deleted: true, file_id: fileId, ...res }, () => `Deleted ${fileId}.`);
}

export async function handleUpload(args, flags, ctx) {
  const localPath = args[0];
  if (!localPath) throw new TdocsError('Usage: tdocs upload <local-file> [--parent <folder-id>] [--to-smartcanvas]', 'INVALID_ARGUMENT');
  const client = await ctx.getClient();
  const parentId = flags.parent ? await resolveFileId(client, flags.parent) : undefined;
  const res = await uploadLocalFile(client, {
    filePath: localPath,
    parentId,
    toSmartCanvas: Boolean(flags['to-smartcanvas']),
    forceRawDriveUpload: Boolean(flags.raw),
  });
  return ctx.output(res, (d) => `Uploaded ${d.name} -> ${d.fileId} ${d.url || ''}`.trim());
}

export async function handleExport(args, flags, ctx) {
  const target = args[0];
  if (!target) throw new TdocsError('Usage: tdocs export <id-or-url> [--format pdf|docx] [--out <path>]', 'INVALID_ARGUMENT');
  const client = await ctx.getClient();
  const fileId = await resolveFileId(client, target);
  const res = await exportRemoteFile(client, {
    fileId,
    format: flags.format,
    outPath: flags.out,
    exportType: flags['with-attachments'] ? 1 : flags['text-only'] ? 3 : 0,
  });
  return ctx.output(res, (d) => {
    if (d.downloaded) return `Exported ${d.fileId} to ${d.outPath} (${d.bytes} bytes)`;
    return `${d.note ? `${d.note}\n` : ''}URL: ${d.url}`;
  });
}
