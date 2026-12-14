import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { TdocsError } from './errors.mjs';

export function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function assertNoUnsupportedTags(content) {
  if (typeof content === 'string' && /<Unsupported\b/i.test(content)) {
    throw new TdocsError(
      'Content contains SmartCanvas <Unsupported .../> placeholder tags which overwrite_page rejects. Use `tdocs call smartcanvas.edit` for targeted block updates or remove the placeholder before overwriting.',
      'UNSUPPORTED_MDX',
    );
  }
}

const IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g;

export async function prepareMarkdownForSmartCanvas(content, { baseDir = process.cwd(), uploadImage = null } = {}) {
  assertNoUnsupportedTags(content);

  const uploadedImages = [];
  const warnings = [];
  const matches = [...content.matchAll(IMAGE_RE)];
  if (matches.length === 0) {
    return { content, uploadedImages, warnings };
  }

  let output = '';
  let lastIndex = 0;

  for (const m of matches) {
    const [full, alt, rawTarget, title] = m;
    output += content.slice(lastIndex, m.index);
    lastIndex = m.index + full.length;

    const target = rawTarget.trim();

    if (/^https?:\/\//i.test(target)) {
      warnings.push(`External image URL is disallowed by Tencent Docs SmartCanvas; converted to link: ${target}`);
      output += `[${alt || target}](${target})`;
      continue;
    }

    // Skip data URIs or bare IDs that don't look like local paths
    if (/^data:/i.test(target) || (!target.includes('/') && !target.includes('\\') && !/\.[a-z0-9]{2,5}$/i.test(target))) {
      output += full;
      continue;
    }

    if (typeof uploadImage !== 'function') {
      warnings.push(`Skipped local image upload (no uploader configured): ${target}`);
      output += full;
      continue;
    }

    const decoded = decodeURIComponent(target);
    const absPath = path.resolve(baseDir, decoded);
    try {
      const buf = await fs.readFile(absPath);
      const fileName = path.basename(absPath);
      const imageId = await uploadImage({
        fileName,
        base64: buf.toString('base64'),
        absPath,
      });
      uploadedImages.push({ localPath: target, fileName, imageId });
      const titleSuffix = title ? ` "${title}"` : '';
      output += `![${alt}](${imageId}${titleSuffix})`;
    } catch (err) {
      warnings.push(`Could not upload local image "${target}": ${err.message}`);
      output += full;
    }
  }

  output += content.slice(lastIndex);
  return { content: output, uploadedImages, warnings };
}
