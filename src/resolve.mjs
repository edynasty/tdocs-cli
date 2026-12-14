import crypto from 'node:crypto';
import { TdocsError } from './errors.mjs';

const URL_FILE_ID_PATTERNS = [
  /\/(?:doc|aio|sheet|slide|form|pdf|mind|flowchart|smartsheet|board|document)\/([A-Za-z0-9_-]{6,})/i,
  /\/desktop\/mydoc\/folder\/([A-Za-z0-9_-]{6,})/i,
  /\/space\/([A-Za-z0-9_-]{6,})/i,
];

export function parseFileIdFromInput(input) {
  if (!input || typeof input !== 'string') {
    throw new TdocsError('Document ID or URL is required', 'INVALID_ARGUMENT');
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new TdocsError('Document ID or URL cannot be empty', 'INVALID_ARGUMENT');
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      for (const re of URL_FILE_ID_PATTERNS) {
        const m = parsed.pathname.match(re);
        if (m && m[1]) {
          return { fileId: m[1], url: trimmed };
        }
      }
      return { fileId: null, url: trimmed };
    } catch {
      throw new TdocsError(`Invalid URL: ${trimmed}`, 'INVALID_ARGUMENT');
    }
  }

  return { fileId: trimmed, url: null };
}

export async function resolveFileId(client, input) {
  const { fileId, url } = parseFileIdFromInput(input);
  if (fileId) return fileId;

  const info = await client.callTool('manage.query_file_info', { url });
  const resolved = info?.file?.file_id || info?.file_id;
  if (!resolved) {
    throw new TdocsError(`Could not resolve file_id from URL: ${url}`, 'RESOLVE_ERROR');
  }
  return resolved;
}

export function truncateTitle(title, maxLen = 36, existingTitles = null) {
  const cleaned = String(title || 'untitled').trim() || 'untitled';
  const chars = [...cleaned];

  let candidate = chars.length <= maxLen ? cleaned : chars.slice(0, maxLen).join('');

  if (existingTitles && existingTitles.has(candidate)) {
    const hash = crypto.createHash('sha256').update(cleaned).digest('hex').slice(0, 4);
    const suffix = `-${hash}`;
    const baseMax = Math.max(1, maxLen - suffix.length);
    candidate = `${chars.slice(0, baseMax).join('')}${suffix}`;

    let counter = 1;
    while (existingTitles.has(candidate)) {
      const extra = `-${counter++}`;
      const cap = Math.max(1, maxLen - extra.length);
      candidate = `${chars.slice(0, cap).join('')}${extra}`;
    }
  }

  return candidate;
}

export function sanitizeLocalName(name) {
  let s = String(name || '').replace(/\0/g, '').trim();
  // Replace path separators and Windows-illegal characters
  s = s.replace(/[\\/]+/g, '_');
  s = s.replace(/[<>:"|?*\x00-\x1f]/g, '_');
  // Remove leading traversal segments or dots-only names
  s = s.replace(/^(\.\._?)+/, '');
  s = s.replace(/^_+/, '');
  s = s.replace(/[. ]+$/, '');
  if (!s || s === '.' || s === '..') {
    return 'untitled';
  }
  return s;
}
