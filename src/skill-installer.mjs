import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TdocsError } from './errors.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGED_SKILL_DIR = path.resolve(MODULE_DIR, '..', 'skills', 'tencent-docs');

export function resolveSkillTargetDirs(target = 'agents', homeDir = os.homedir()) {
  const norm = String(target || 'agents').trim();
  if (norm === 'agents') return [path.join(homeDir, '.agents', 'skills', 'tencent-docs')];
  if (norm === 'claude') return [path.join(homeDir, '.claude', 'skills', 'tencent-docs')];
  if (norm === 'codex') return [path.join(homeDir, '.codex', 'skills', 'tencent-docs')];
  if (norm === 'all') {
    return [
      path.join(homeDir, '.agents', 'skills', 'tencent-docs'),
      path.join(homeDir, '.claude', 'skills', 'tencent-docs'),
      path.join(homeDir, '.codex', 'skills', 'tencent-docs'),
    ];
  }
  return [path.resolve(norm)];
}

async function copyDirRecursive(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, dstPath);
    }
  }
}

export async function installPackagedSkill({
  target = 'agents',
  sourceDir = PACKAGED_SKILL_DIR,
  homeDir = os.homedir(),
} = {}) {
  try {
    await fs.access(path.join(sourceDir, 'SKILL.md'));
  } catch {
    throw new TdocsError(`Packaged skill not found at ${sourceDir}`, 'SKILL_MISSING');
  }

  const destDirs = resolveSkillTargetDirs(target, homeDir);
  const installed = [];
  for (const dst of destDirs) {
    await copyDirRecursive(sourceDir, dst);
    installed.push(dst);
  }
  return { sourceDir, installed };
}
