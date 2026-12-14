import { TdocsError } from '../errors.mjs';
import { PACKAGED_SKILL_DIR, installPackagedSkill } from '../skill-installer.mjs';

export async function handleSkillCommand(sub, args, flags, ctx) {
  const action = sub || 'path';

  if (action === 'path') {
    return ctx.output({ sourceDir: PACKAGED_SKILL_DIR }, (d) => d.sourceDir);
  }

  if (action === 'install') {
    const target = flags.target || args[0] || 'agents';
    const res = await installPackagedSkill({ target });
    return ctx.output(res, (d) => `Installed tencent-docs skill to:\n${d.installed.map((p) => `  - ${p}`).join('\n')}`);
  }

  throw new TdocsError(`Unknown skill subcommand: ${action}. Expected install|path`, 'INVALID_ARGUMENT');
}
