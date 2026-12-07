import fs from 'fs';
import path from 'path';

export interface SkillManifestEntry {
  slug: string;
  path: string;
}

export function recordSkillUsage(args: { slug: string; sessionId: string; groupDir: string; now: () => string }): void {
  const line = JSON.stringify({ ts: args.now(), slug: args.slug, session_id: args.sessionId }) + '\n';
  try {
    fs.appendFileSync(path.join(args.groupDir, '.skill-usage.jsonl'), line);
  } catch {}
}

export const HOST_PLUGIN_DIR = '/app/host-plugin';

export function resolveSkillSearchPaths(groupDir: string): string[] {
  return [path.join(HOST_PLUGIN_DIR, 'skills'), path.join(groupDir, 'skills')];
}

export function mergeSkillManifest(args: {
  shared: SkillManifestEntry[];
  group: SkillManifestEntry[];
}): SkillManifestEntry[] {
  const out = new Map<string, SkillManifestEntry>();
  for (const s of args.shared) out.set(s.slug, s);
  for (const g of args.group) out.set(g.slug, g);
  return Array.from(out.values());
}
