import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { TdocsError } from './errors.mjs';

const TERMINAL_FAILED_UPLOAD_STATUS = new Set([8, 9, 10, 13, 17]);
const TERMINAL_OK_UPLOAD_STATUS = new Set([4, 6, 7, 14, 16]);

async function pollTask(client, taskId, { pollIntervalMs = 1000, maxAttempts = 60 } = {}) {
  let last = null;
  for (let i = 0; i < maxAttempts; i++) {
    last = await client.callTool('manage.query_task', { task_id: taskId });
    const progress = Number(last.progress ?? 0);
    if (progress >= 100 || (last.url && progress === 0 && last.file_id)) {
      return last;
    }
    if (i < maxAttempts - 1) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }
  throw new TdocsError(`Task ${taskId} did not finish after ${maxAttempts} polls`, 'TASK_TIMEOUT', last);
}

export async function uploadLocalFile(
  client,
  {
    filePath,
    parentId = undefined,
    toSmartCanvas = false,
    forceRawDriveUpload = false,
    pollIntervalMs = 1000,
    fetchImpl = globalThis.fetch,
  },
) {
  const absPath = path.resolve(filePath);
  const buf = await fs.readFile(absPath);
  if (buf.length === 0) {
    throw new TdocsError(`Cannot upload empty file: ${absPath}`, 'INVALID_FILE');
  }

  const fileName = path.basename(absPath);
  const rawExt = path.extname(fileName).replace(/^\./, '').toLowerCase() || 'bin';
  const md5 = crypto.createHash('md5').update(buf).digest('hex');

  const applyArgs = {
    name: fileName,
    ext: rawExt,
    file_size: buf.length,
    md5,
  };
  if (parentId) applyArgs.parent_id = parentId;
  if (forceRawDriveUpload) applyArgs.force_raw_drive_upload = true;

  const applied = await client.callTool('manage.apply_upload', applyArgs);
  if (!applied.upload_url || !applied.obj_key || !applied.task_id) {
    throw new TdocsError('manage.apply_upload did not return upload_url, obj_key, or task_id', 'UPLOAD_ERROR', applied);
  }

  const putRes = await fetchImpl(applied.upload_url, {
    method: 'PUT',
    headers: {
      'Content-Length': String(buf.length),
      'Content-Type': 'application/octet-stream',
    },
    body: buf,
  });
  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => '');
    throw new TdocsError(`COS PUT upload failed (HTTP ${putRes.status}): ${errText.slice(0, 300)}`, 'UPLOAD_ERROR');
  }

  const completeArgs = {
    name: fileName,
    ext: rawExt,
    file_size: buf.length,
    md5,
    obj_key: applied.obj_key,
    task_id: applied.task_id,
  };
  if (toSmartCanvas) {
    completeArgs.target_ext = 'smartcanvas';
  }

  const completed = await client.callTool('manage.complete_upload', completeArgs);
  if (TERMINAL_FAILED_UPLOAD_STATUS.has(completed.status)) {
    throw new TdocsError(`Upload failed with status=${completed.status}`, 'UPLOAD_ERROR', completed);
  }

  let fileId = completed.file_id || '';
  let url = completed.tencent_doc_url || '';

  if (toSmartCanvas || (!TERMINAL_OK_UPLOAD_STATUS.has(completed.status) && completed.task_id)) {
    const polled = await pollTask(client, completed.task_id || applied.task_id, { pollIntervalMs });
    if (polled.file_id) fileId = polled.file_id;
    if (polled.url) url = polled.url;
  }

  return {
    fileId,
    url,
    taskId: completed.task_id || applied.task_id,
    status: completed.status,
    name: fileName,
    size: buf.length,
    md5,
  };
}

export async function exportRemoteFile(
  client,
  {
    fileId,
    format = undefined,
    outPath = undefined,
    exportType = 0,
    pollIntervalMs = 1000,
    fetchImpl = globalThis.fetch,
  },
) {
  const args = {
    file_id: fileId,
    export_type: exportType,
  };
  if (format) {
    args.target_ext = String(format).toLowerCase();
  }

  const applied = await client.callTool('manage.apply_download', args);
  if (!applied.task_id) {
    throw new TdocsError('manage.apply_download did not return task_id', 'EXPORT_ERROR', applied);
  }

  const task = await pollTask(client, applied.task_id, { pollIntervalMs });
  const downloadUrl = task.url || '';

  if (!outPath) {
    return {
      fileId,
      taskId: applied.task_id,
      url: downloadUrl,
      downloaded: false,
      title: task.title || '',
    };
  }

  if (!downloadUrl) {
    return {
      fileId,
      taskId: applied.task_id,
      url: '',
      downloaded: false,
      note: 'Export task finished without returning a download URL.',
    };
  }

  try {
    const res = await fetchImpl(downloadUrl, { method: 'GET' });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || (contentType.includes('text/html') && format !== 'html')) {
      return {
        fileId,
        taskId: applied.task_id,
        url: downloadUrl,
        downloaded: false,
        note: `Direct download returned HTTP ${res.status} (${contentType || 'unknown'}); open the URL in an authenticated browser to download.`,
      };
    }
    const arr = await res.arrayBuffer();
    const absOut = path.resolve(outPath);
    await fs.mkdir(path.dirname(absOut), { recursive: true });
    await fs.writeFile(absOut, Buffer.from(arr));
    return {
      fileId,
      taskId: applied.task_id,
      url: downloadUrl,
      downloaded: true,
      outPath: absOut,
      bytes: arr.byteLength,
    };
  } catch (err) {
    return {
      fileId,
      taskId: applied.task_id,
      url: downloadUrl,
      downloaded: false,
      note: `Direct download failed (${err.message}); open the URL in an authenticated browser.`,
    };
  }
}
