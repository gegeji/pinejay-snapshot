import fs from 'node:fs/promises';
import path from 'node:path';

export interface FileArtifact {
  type: 'file_changed';
  target: string;
  detail: 'created' | 'modified' | 'deleted';
}

export interface FileChangeBaseline {
  toArtifacts(): Promise<FileArtifact[]>;
}

export interface MakeFileBaselineOptions {
  root: string;
  ignore: string[];
}

async function walk(root: string, ignore: Set<string>): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  async function recurse(dir: string, rel: string): Promise<void> {
    const ents = await fs.readdir(dir, { withFileTypes: true });
    for (const ent of ents) {
      if (ent.isDirectory()) {
        if (ignore.has(ent.name)) continue;
        await recurse(path.join(dir, ent.name), rel ? `${rel}/${ent.name}` : ent.name);
      } else if (ent.isFile()) {
        const relPath = rel ? `${rel}/${ent.name}` : ent.name;
        const stat = await fs.stat(path.join(dir, ent.name));
        result.set(relPath, stat.mtimeMs);
      }
    }
  }
  try {
    await recurse(root, '');
  } catch {}
  return result;
}

export async function makeFileChangeBaseline(opts: MakeFileBaselineOptions): Promise<FileChangeBaseline> {
  const ignore = new Set(opts.ignore);
  const before = await walk(opts.root, ignore);

  return {
    async toArtifacts() {
      const after = await walk(opts.root, ignore);
      const artifacts: FileArtifact[] = [];
      for (const [rel, mt] of after.entries()) {
        const prev = before.get(rel);
        if (prev === undefined) {
          artifacts.push({ type: 'file_changed', target: rel, detail: 'created' });
        } else if (mt !== prev) {
          artifacts.push({ type: 'file_changed', target: rel, detail: 'modified' });
        }
      }
      for (const rel of before.keys()) {
        if (!after.has(rel)) {
          artifacts.push({ type: 'file_changed', target: rel, detail: 'deleted' });
        }
      }
      return artifacts;
    },
  };
}
