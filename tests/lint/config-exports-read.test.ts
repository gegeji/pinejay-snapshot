import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CONFIG = path.join('src', 'shared', 'config.ts');
const SCAN_DIRS = ['src', 'scripts', 'setup', 'container/agent-runner/src', 'web/src'];

function sourceFiles(): string[] {
  const out: string[] = [];
  const stack = SCAN_DIRS.map((d) => path.join(REPO_ROOT, d));
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
    }
  }
  return out;
}

function configExports(source: string): string[] {
  const names = [...source.matchAll(/^export (?:const|let|function|async function|class) ([A-Za-z_$][\w$]*)/gm)].map(
    (match) => match[1]!,
  );
  for (const match of source.matchAll(/^export \{([^}]*)\}/gm)) {
    names.push(
      ...match[1]!
        .split(',')
        .map((name) =>
          name
            .trim()
            .split(/\s+as\s+/)
            .pop()!,
        )
        .filter(Boolean),
    );
  }
  return names;
}

describe('src/shared/config.ts exports', () => {
  it('are each read by a production file outside config.ts', () => {
    const exports = configExports(fs.readFileSync(path.join(REPO_ROOT, CONFIG), 'utf8'));
    expect(exports.length).toBeGreaterThan(10);
    const texts = sourceFiles()
      .filter((file) => path.relative(REPO_ROOT, file) !== CONFIG)
      .map((file) => fs.readFileSync(file, 'utf8'));
    const unread = exports.filter((name) => !texts.some((text) => new RegExp(`\\b${name}\\b`).test(text)));
    expect(unread).toEqual([]);
  });
});
