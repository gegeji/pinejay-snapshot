import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';

export type SkillManifestSnapshot = { fingerprint: string; customSkillCount: number };

export function providerSkillHome(providerName: string): string | null {
  const home = process.env.HOME || '/home/node';
  const normalized = providerName.toLowerCase();
  if (normalized === 'codex') return path.join(home, '.codex', 'skills');
  return null;
}

export function readSkillManifestSnapshot(providerName: string): SkillManifestSnapshot | null {
  const skillsDir = providerSkillHome(providerName);
  if (!skillsDir) return null;
  let entries: string[];
  try {
    entries = fs.readdirSync(skillsDir).sort();
  } catch {
    return null;
  }

  const parts: string[] = [];
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const skillDir = path.join(skillsDir, name);
    const skillMd = path.join(skillDir, 'SKILL.md');
    let target = '';
    try {
      const stat = fs.lstatSync(skillDir);
      target = stat.isSymbolicLink() ? fs.readlinkSync(skillDir) : 'dir';
    } catch {
      continue;
    }
    let bodyHash = 'missing';
    try {
      bodyHash = createHash('sha256').update(fs.readFileSync(skillMd)).digest('hex');
    } catch {}
    parts.push(`${name}\t${target}\t${bodyHash}`);
  }

  return {
    fingerprint: createHash('sha256').update(parts.join('\n')).digest('hex'),
    customSkillCount: parts.length,
  };
}
