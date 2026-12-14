import fs from 'node:fs/promises';
import path from 'node:path';
import { TdocsError } from './errors.mjs';
import { assertNoUnsupportedTags, prepareMarkdownForSmartCanvas, sha256 } from './markdown.mjs';
import { sanitizeLocalName, truncateTitle } from './resolve.mjs';
import { exportRemoteFile, uploadLocalFile } from './transfer.mjs';
import {
  createSmartCanvasWithFallback,
  listFolderFiles,
  readSmartCanvasPage,
} from './commands/files.mjs';
import { ENTER_RULE_MAP } from './commands/share.mjs';

export const MANIFEST_FILE = '.tdocs-sync.json';

const ALWAYS_IGNORE_SEGMENTS = new Set(['.git', 'node_modules', MANIFEST_FILE]);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp']);

function toPosixRel(relPath) {
  return relPath.split(path.sep).join('/');
}

function globToRegex(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*';
        i++;
        if (pattern[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('\\^$+?.()|[]{}'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return new RegExp(`^${re}$`);
}

async function loadGitignoreRules(rootDir) {
  const rules = [];
  try {
    const raw = await fs.readFile(path.join(rootDir, '.gitignore'), 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const negated = line.startsWith('!');
      let pat = negated ? line.slice(1).trim() : line;
      const dirOnly = pat.endsWith('/');
      if (dirOnly) pat = pat.slice(0, -1);
      const anchored = pat.startsWith('/');
      if (anchored) pat = pat.slice(1);
      const hasSlash = pat.includes('/');
      const regex = globToRegex(pat);
      rules.push({ negated, dirOnly, anchored, hasSlash, regex });
    }
  } catch {
    // No .gitignore present
  }
  return rules;
}

function isIgnored(relPosix, isDir, rules) {
  const parts = relPosix.split('/');
  for (const part of parts) {
    if (ALWAYS_IGNORE_SEGMENTS.has(part) || part.startsWith('.')) {
      return true;
    }
  }
  let ignored = false;
  const baseName = parts[parts.length - 1];
  for (const r of rules) {
    if (r.dirOnly && !isDir) {
      // Also match files inside an ignored directory
      const matchedParent = parts.slice(0, -1).some((seg, idx) => {
        const sub = parts.slice(0, idx + 1).join('/');
        return r.anchored || r.hasSlash ? r.regex.test(sub) : r.regex.test(seg);
      });
      if (matchedParent) ignored = !r.negated;
      continue;
    }
    const target = r.anchored || r.hasSlash ? relPosix : baseName;
    if (r.regex.test(target)) {
      ignored = !r.negated;
    }
  }
  return ignored;
}

async function walkLocalFiles(rootDir, rules, subRel = '', out = []) {
  const absDir = subRel ? path.join(rootDir, subRel) : rootDir;
  const entries = await fs.readdir(absDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const rel = subRel ? `${subRel}/${entry.name}` : entry.name;
    const isDir = entry.isDirectory();
    if (isIgnored(rel, isDir, rules)) continue;
    if (isDir) {
      await walkLocalFiles(rootDir, rules, rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

export async function loadManifest(dir) {
  const rootDir = path.resolve(dir);
  const manifestPath = path.join(rootDir, MANIFEST_FILE);
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const data = JSON.parse(raw);
    return {
      rootDir,
      manifestPath,
      manifest: {
        version: data.version || 1,
        profile: data.profile || 'enterprise',
        parentId: data.parentId,
        parentUrl: data.parentUrl || '',
        folders: data.folders && typeof data.folders === 'object' ? data.folders : {},
        files: data.files && typeof data.files === 'object' ? data.files : {},
      },
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new TdocsError(
        `No ${MANIFEST_FILE} found in ${rootDir}. Run \`tdocs sync init --dir "${rootDir}" --parent <folder-id>\` first.`,
        'SYNC_NOT_INITIALIZED',
      );
    }
    throw new TdocsError(`Failed to parse ${manifestPath}: ${err.message}`, 'MANIFEST_ERROR');
  }
}

export async function saveManifest(manifestPath, manifest) {
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

export async function syncInit({ dir = '.', parentId, profile = 'enterprise', parentUrl = '' }) {
  if (!parentId) {
    throw new TdocsError('sync init requires --parent <folder-id-or-url>', 'INVALID_ARGUMENT');
  }
  const rootDir = path.resolve(dir);
  await fs.mkdir(rootDir, { recursive: true });
  const manifestPath = path.join(rootDir, MANIFEST_FILE);

  let existing = null;
  try {
    existing = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch {
    // Fresh init
  }

  const manifest = {
    version: 1,
    profile,
    parentId,
    parentUrl,
    folders: existing?.folders || {},
    files: existing?.files || {},
  };
  await saveManifest(manifestPath, manifest);
  return { rootDir, manifestPath, manifest };
}

export async function syncStatus({ dir = '.' }) {
  const { rootDir, manifest } = await loadManifest(dir);
  const rules = await loadGitignoreRules(rootDir);
  const localFiles = await walkLocalFiles(rootDir, rules);
  const localSet = new Set(localFiles);

  const untrackedLocal = [];
  const modifiedLocal = [];
  const cleanLocal = [];
  const missingLocal = [];

  for (const rel of localFiles) {
    const entry = manifest.files[rel];
    if (!entry) {
      untrackedLocal.push(rel);
      continue;
    }
    const buf = await fs.readFile(path.join(rootDir, rel));
    const curSha = sha256(buf);
    if (curSha === entry.lastPushLocalSha256 || curSha === entry.lastPullLocalSha256) {
      cleanLocal.push(rel);
    } else {
      modifiedLocal.push(rel);
    }
  }

  for (const rel of Object.keys(manifest.files)) {
    if (!localSet.has(rel)) {
      missingLocal.push(rel);
    }
  }

  return {
    rootDir,
    profile: manifest.profile,
    parentId: manifest.parentId,
    trackedCount: Object.keys(manifest.files).length,
    untrackedLocal,
    modifiedLocal,
    cleanLocal,
    missingLocal,
  };
}

async function ensureRemoteFolder(client, manifest, relDir, dryRun) {
  if (!relDir || relDir === '.') return manifest.parentId;
  const parts = relDir.split('/').filter(Boolean);
  let currentParentId = manifest.parentId;
  let accum = '';

  for (const part of parts) {
    accum = accum ? `${accum}/${part}` : part;
    if (manifest.folders[accum]) {
      currentParentId = manifest.folders[accum];
      continue;
    }
    if (dryRun) {
      currentParentId = `DRY_FOLDER_${accum}`;
      continue;
    }
    // Check if folder with same title already exists remotely before creating a duplicate
    const existing = await listFolderFiles(client, { listType: 1, parentId: currentParentId, all: true });
    const safeTitle = truncateTitle(part, 36);
    const match = (existing.files || []).find((f) => f.type === 10 && (f.title === safeTitle || f.name === safeTitle));
    if (match) {
      manifest.folders[accum] = match.file_id;
      currentParentId = match.file_id;
    } else {
      const created = await client.callTool('manage.create_file', {
        type: 10,
        title: safeTitle,
        parent_id: currentParentId,
      });
      manifest.folders[accum] = created.file_id;
      currentParentId = created.file_id;
    }
  }
  return currentParentId;
}

function parseEnterRule(rule) {
  if (rule === undefined || rule === null || rule === '') return null;
  const raw = String(rule).toLowerCase();
  if (raw in ENTER_RULE_MAP) return ENTER_RULE_MAP[raw];
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 0 && n <= 4) return n;
  throw new TdocsError(`Invalid --share enter-rule "${rule}". Expected edit|view|member-review|admin-review|write`, 'INVALID_ARGUMENT');
}

function isMarkdownFile(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  return ext === '.md' || ext === '.markdown' || ext === '.mdx';
}

function matchesTargetPath(relPath, targetPath, rootDir) {
  if (!targetPath) return true;
  const resolvedTarget = path.resolve(targetPath);
  const relTarget = toPosixRel(path.relative(rootDir, resolvedTarget));
  const norm = relTarget.startsWith('..') ? toPosixRel(targetPath).replace(/^\.\//, '') : relTarget;
  return relPath === norm || relPath.startsWith(`${norm}/`);
}

function resolveSafeLocalPath(rootDir, relPosix) {
  const abs = path.resolve(rootDir, relPosix);
  const rootWithSep = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  if (abs !== rootDir && !abs.startsWith(rootWithSep)) {
    throw new TdocsError(`Refusing unsafe path outside sync root: ${relPosix}`, 'UNSAFE_PATH');
  }
  return abs;
}

export async function syncPush(
  client,
  {
    dir = '.',
    targetPath = undefined,
    force = false,
    dryRun = false,
    shareEnterRule = undefined,
    fetchImpl = globalThis.fetch,
  } = {},
) {
  const { rootDir, manifestPath, manifest } = await loadManifest(dir);
  const rules = await loadGitignoreRules(rootDir);
  const enterRuleNum = parseEnterRule(shareEnterRule);

  const allLocal = (await walkLocalFiles(rootDir, rules)).filter((rel) =>
    matchesTargetPath(rel, targetPath, rootDir),
  );

  const mdFiles = allLocal.filter(isMarkdownFile);
  const nonMdFiles = allLocal.filter((rel) => !isMarkdownFile(rel));
  const embeddedImages = new Set();

  const report = {
    dryRun,
    created: [],
    updated: [],
    skipped: [],
    conflicts: [],
    warnings: [],
  };

  // Track sibling titles per parent folder for deterministic 36-char disambiguation
  const usedTitlesByFolder = new Map();
  for (const [rel, meta] of Object.entries(manifest.files)) {
    const dirKey = toPosixRel(path.dirname(rel));
    if (!usedTitlesByFolder.has(dirKey)) usedTitlesByFolder.set(dirKey, new Set());
    if (meta.remoteTitle) usedTitlesByFolder.get(dirKey).add(meta.remoteTitle);
  }

  // 1. Push Markdown files first (collecting embedded local images)
  for (const rel of mdFiles) {
    const absPath = path.join(rootDir, rel);
    const rawText = await fs.readFile(absPath, 'utf8');
    const localSha = sha256(rawText);
    const entry = manifest.files[rel];
    const relDir = toPosixRel(path.dirname(rel));
    const folderKey = relDir === '.' ? '' : relDir;

    // Collect local image references even if unchanged so they aren't duplicated as raw drive files
    const imgMatches = [...rawText.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)];
    for (const m of imgMatches) {
      const target = m[1].trim();
      if (!/^https?:\/\//i.test(target) && !/^data:/i.test(target)) {
        const imgAbs = path.resolve(path.dirname(absPath), decodeURIComponent(target));
        const imgRel = toPosixRel(path.relative(rootDir, imgAbs));
        if (!imgRel.startsWith('..') && IMAGE_EXTS.has(path.extname(imgRel).toLowerCase())) {
          embeddedImages.add(imgRel);
        }
      }
    }

    if (entry && !force && (localSha === entry.lastPushLocalSha256 || localSha === entry.lastPullLocalSha256)) {
      report.skipped.push({ relPath: rel, reason: 'unchanged' });
      continue;
    }

    assertNoUnsupportedTags(rawText);

    if (!entry) {
      const parentId = await ensureRemoteFolder(client, manifest, folderKey, dryRun);
      const baseTitle = path.basename(rel, path.extname(rel));
      if (!usedTitlesByFolder.has(relDir)) usedTitlesByFolder.set(relDir, new Set());
      const titleSet = usedTitlesByFolder.get(relDir);
      const remoteTitle = truncateTitle(baseTitle, 36, titleSet);
      titleSet.add(remoteTitle);

      if (dryRun) {
        report.created.push({ relPath: rel, kind: 'smartcanvas', remoteTitle, dryRun: true });
        continue;
      }

      const created = await createSmartCanvasWithFallback(client, {
        title: remoteTitle,
        content: rawText,
        parentId,
        contentFormat: 'markdown',
        baseDir: path.dirname(absPath),
      });
      if (created.warnings?.length) {
        for (const w of created.warnings) report.warnings.push(`${rel}: ${w}`);
      }
      if (enterRuleNum !== null) {
        await client.callTool('manage.set_privilege', { file_id: created.file_id, enter_rule: enterRuleNum });
      }

      // Capture canonical remote hash right after create for future conflict detection
      let remoteSha = sha256(rawText);
      try {
        const readBack = await readSmartCanvasPage(client, { fileId: created.file_id });
        if (typeof readBack.content === 'string') {
          remoteSha = sha256(readBack.content);
        }
      } catch {
        // Keep local content hash as baseline if readback unavailable
      }

      manifest.files[rel] = {
        fileId: created.file_id,
        url: created.url || '',
        kind: 'smartcanvas',
        docType: 8,
        remoteTitle,
        lastPushLocalSha256: localSha,
        lastPullLocalSha256: localSha,
        lastSyncedRemoteSha256: remoteSha,
        syncedAt: new Date().toISOString(),
      };
      report.created.push({ relPath: rel, kind: 'smartcanvas', fileId: created.file_id, url: created.url || '' });
      continue;
    }

    // Existing SmartCanvas mapping: verify remote hasn't diverged unless --force
    if (!force && entry.lastSyncedRemoteSha256) {
      const remoteRead = await readSmartCanvasPage(client, { fileId: entry.fileId });
      const remoteSha = sha256(remoteRead.content || '');
      if (remoteSha !== entry.lastSyncedRemoteSha256) {
        report.conflicts.push({
          relPath: rel,
          fileId: entry.fileId,
          reason: 'Remote document changed since last sync. Run `tdocs sync pull` first or pass `--force` to overwrite.',
        });
        continue;
      }
    }

    if (dryRun) {
      report.updated.push({ relPath: rel, kind: 'smartcanvas', fileId: entry.fileId, dryRun: true });
      continue;
    }

    const prepared = await prepareMarkdownForSmartCanvas(rawText, {
      baseDir: path.dirname(absPath),
      uploadImage: async ({ fileName, base64 }) => {
        const up = await client.callTool('manage.upload_image', { file_name: fileName, image_base64: base64 });
        return up.image_id;
      },
    });
    if (prepared.warnings.length) {
      for (const w of prepared.warnings) report.warnings.push(`${rel}: ${w}`);
    }

    await client.callTool('smartcanvas.overwrite_page', {
      file_id: entry.fileId,
      content: prepared.content,
    });

    let newRemoteSha = sha256(prepared.content);
    try {
      const readBack = await readSmartCanvasPage(client, { fileId: entry.fileId });
      if (typeof readBack.content === 'string') newRemoteSha = sha256(readBack.content);
    } catch {
      // Fallback to pushed payload hash
    }

    entry.lastPushLocalSha256 = localSha;
    entry.lastSyncedRemoteSha256 = newRemoteSha;
    entry.syncedAt = new Date().toISOString();
    report.updated.push({ relPath: rel, kind: 'smartcanvas', fileId: entry.fileId, url: entry.url || '' });
  }

  // 2. Push non-Markdown files (skipping images already embedded in synced Markdown files)
  for (const rel of nonMdFiles) {
    if (embeddedImages.has(rel)) {
      report.skipped.push({ relPath: rel, reason: 'embedded-markdown-image' });
      continue;
    }

    const absPath = path.join(rootDir, rel);
    const buf = await fs.readFile(absPath);
    if (buf.length === 0) {
      report.warnings.push(`${rel}: skipped empty file (0 bytes)`);
      continue;
    }

    const localSha = sha256(buf);
    const entry = manifest.files[rel];
    // Binaries create a new remote file on upload; avoid duplicating unchanged binaries on whole-dir --force
    if (entry && (!force || !targetPath) && (localSha === entry.lastPushLocalSha256 || localSha === entry.lastPullLocalSha256)) {
      report.skipped.push({ relPath: rel, reason: 'unchanged' });
      continue;
    }

    const relDir = toPosixRel(path.dirname(rel));
    const folderKey = relDir === '.' ? '' : relDir;
    const parentId = await ensureRemoteFolder(client, manifest, folderKey, dryRun);

    if (dryRun) {
      (entry ? report.updated : report.created).push({ relPath: rel, kind: 'binary', dryRun: true });
      continue;
    }

    const uploaded = await uploadLocalFile(client, {
      filePath: absPath,
      parentId,
      pollIntervalMs: 500,
      fetchImpl,
    });
    if (enterRuleNum !== null && uploaded.fileId) {
      await client.callTool('manage.set_privilege', { file_id: uploaded.fileId, enter_rule: enterRuleNum });
    }

    const wasTracked = Boolean(entry);
    manifest.files[rel] = {
      fileId: uploaded.fileId,
      url: uploaded.url || '',
      kind: 'binary',
      docType: 0,
      remoteTitle: uploaded.name,
      lastPushLocalSha256: localSha,
      lastPullLocalSha256: localSha,
      lastSyncedRemoteSha256: localSha,
      syncedAt: new Date().toISOString(),
    };
    (wasTracked ? report.updated : report.created).push({
      relPath: rel,
      kind: 'binary',
      fileId: uploaded.fileId,
      url: uploaded.url || '',
    });
  }

  if (!dryRun) {
    await saveManifest(manifestPath, manifest);
  }
  return report;
}

export async function syncPull(
  client,
  {
    dir = '.',
    targetPath = undefined,
    force = false,
    dryRun = false,
    discover = true,
    fetchImpl = globalThis.fetch,
  } = {},
) {
  const { rootDir, manifestPath, manifest } = await loadManifest(dir);

  const report = {
    dryRun,
    updated: [],
    discovered: [],
    skipped: [],
    conflicts: [],
    remoteLinks: [],
    warnings: [],
  };

  const trackedByFileId = new Map();
  for (const [rel, meta] of Object.entries(manifest.files)) {
    if (meta.fileId) trackedByFileId.set(meta.fileId, rel);
  }

  // 1. Pull updates for already-mapped SmartCanvas/Doc files (verbatim MDX!)
  for (const [rel, meta] of Object.entries(manifest.files)) {
    if (!matchesTargetPath(rel, targetPath, rootDir)) continue;
    if (meta.kind !== 'smartcanvas') {
      report.skipped.push({ relPath: rel, reason: 'binary-already-tracked' });
      continue;
    }

    const absPath = resolveSafeLocalPath(rootDir, rel);
    let localExists = true;
    let localText = '';
    try {
      localText = await fs.readFile(absPath, 'utf8');
    } catch {
      localExists = false;
    }

    if (localExists && !force) {
      const localSha = sha256(localText);
      if (localSha !== meta.lastPushLocalSha256 && localSha !== meta.lastPullLocalSha256) {
        report.conflicts.push({
          relPath: rel,
          fileId: meta.fileId,
          reason: 'Local file has unsaved changes. Commit/push first or pass `--force` to overwrite local file.',
        });
        continue;
      }
    }

    const remoteRes = await readSmartCanvasPage(client, { fileId: meta.fileId });
    const remoteContent = remoteRes.content || '';
    const remoteSha = sha256(remoteContent);

    if (localExists && !force && sha256(localText) === remoteSha) {
      meta.lastSyncedRemoteSha256 = remoteSha;
      report.skipped.push({ relPath: rel, reason: 'up-to-date' });
      continue;
    }

    if (dryRun) {
      report.updated.push({ relPath: rel, fileId: meta.fileId, dryRun: true });
      continue;
    }

    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, remoteContent, 'utf8');
    meta.lastPullLocalSha256 = remoteSha;
    meta.lastSyncedRemoteSha256 = remoteSha;
    meta.syncedAt = new Date().toISOString();
    report.updated.push({ relPath: rel, fileId: meta.fileId });
  }

  // 2. Auto-discover newly created teammate docs & subfolders in remote folder
  if (discover && !targetPath) {
    const visitedFolders = new Set();

    async function walkRemote(folderId, relDir) {
      if (visitedFolders.has(folderId)) return;
      visitedFolders.add(folderId);

      const listed = await listFolderFiles(client, { listType: 1, parentId: folderId, all: true });
      for (const item of listed.files || []) {
        const fid = item.file_id || item.id;
        if (!fid) continue;
        const rawTitle = item.title || item.name || fid;
        const safeName = sanitizeLocalName(rawTitle);

        if (item.type === 10) {
          const subRel = relDir ? `${relDir}/${safeName}` : safeName;
          resolveSafeLocalPath(rootDir, subRel);
          if (!dryRun) {
            manifest.folders[subRel] = fid;
          }
          await walkRemote(fid, subRel);
          continue;
        }

        if (trackedByFileId.has(fid)) {
          continue;
        }

        // SmartCanvas (8) or Classic Doc (1) -> pull verbatim MDX/text into .md
        if (item.type === 8 || item.type === 1) {
          const baseFile = safeName.toLowerCase().endsWith('.md') ? safeName : `${safeName}.md`;
          let candidateRel = relDir ? `${relDir}/${baseFile}` : baseFile;
          if (manifest.files[candidateRel]) {
            const stem = baseFile.replace(/\.md$/i, '');
            candidateRel = relDir ? `${relDir}/${stem}-${fid.slice(0, 6)}.md` : `${stem}-${fid.slice(0, 6)}.md`;
          }
          const absPath = resolveSafeLocalPath(rootDir, candidateRel);

          if (dryRun) {
            report.discovered.push({ relPath: candidateRel, fileId: fid, kind: 'smartcanvas', dryRun: true });
            continue;
          }

          let content = '';
          if (item.type === 8) {
            const r = await readSmartCanvasPage(client, { fileId: fid });
            content = r.content || '';
          } else {
            const r = await client.callTool('manage.get_content', { file_id: fid });
            content = r.content || '';
          }

          await fs.mkdir(path.dirname(absPath), { recursive: true });
          await fs.writeFile(absPath, content, 'utf8');
          const contentSha = sha256(content);
          manifest.files[candidateRel] = {
            fileId: fid,
            url: item.doc_url || item.url || '',
            kind: 'smartcanvas',
            docType: item.type,
            remoteTitle: rawTitle,
            lastPushLocalSha256: contentSha,
            lastPullLocalSha256: contentSha,
            lastSyncedRemoteSha256: contentSha,
            syncedAt: new Date().toISOString(),
          };
          trackedByFileId.set(fid, candidateRel);
          report.discovered.push({ relPath: candidateRel, fileId: fid, kind: 'smartcanvas' });
          continue;
        }

        // Non-Markdown / PDF / Office / Sheet / Slide -> try export download; gracefully record URL if cookie-gated
        const extFromName = path.extname(safeName).replace(/^\./, '').toLowerCase();
        const inferredExt = extFromName || (item.ext ? String(item.ext).toLowerCase() : item.type === 5 ? 'pdf' : '');
        const fileName = inferredExt && !safeName.toLowerCase().endsWith(`.${inferredExt}`)
          ? `${safeName}.${inferredExt}`
          : safeName;
        const candidateRel = relDir ? `${relDir}/${fileName}` : fileName;
        const absPath = resolveSafeLocalPath(rootDir, candidateRel);

        if (dryRun) {
          report.discovered.push({ relPath: candidateRel, fileId: fid, kind: 'binary', dryRun: true });
          continue;
        }

        try {
          const exp = await exportRemoteFile(client, {
            fileId: fid,
            format: inferredExt === 'pdf' || inferredExt === 'docx' ? inferredExt : undefined,
            outPath: absPath,
            pollIntervalMs: 500,
            fetchImpl,
          });
          if (exp.downloaded) {
            const buf = await fs.readFile(absPath);
            const fileSha = sha256(buf);
            manifest.files[candidateRel] = {
              fileId: fid,
              url: item.doc_url || item.url || exp.url || '',
              kind: 'binary',
              docType: item.type || 0,
              remoteTitle: rawTitle,
              lastPushLocalSha256: fileSha,
              lastPullLocalSha256: fileSha,
              lastSyncedRemoteSha256: fileSha,
              syncedAt: new Date().toISOString(),
            };
            trackedByFileId.set(fid, candidateRel);
            report.discovered.push({ relPath: candidateRel, fileId: fid, kind: 'binary' });
          } else {
            report.remoteLinks.push({
              fileId: fid,
              title: rawTitle,
              url: item.doc_url || item.url || exp.url || '',
              note: exp.note || 'Could not directly download; open URL in browser.',
            });
          }
        } catch (err) {
          report.remoteLinks.push({
            fileId: fid,
            title: rawTitle,
            url: item.doc_url || item.url || '',
            note: `Skipped binary download (${err.message}); open URL in browser.`,
          });
        }
      }
    }

    await walkRemote(manifest.parentId, '');
  }

  if (!dryRun) {
    await saveManifest(manifestPath, manifest);
  }
  return report;
}
