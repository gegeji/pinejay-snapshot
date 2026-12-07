import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOTS = ['src', 'container/agent-runner/src'];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      sourceFiles(full, out);
      continue;
    }
    if (!entry.endsWith('.ts') && !entry.endsWith('.tsx')) continue;
    if (entry.includes('.test.')) continue;
    out.push(full);
  }
  return out;
}

describe('throwSite values', () => {
  it('never end in a line number', () => {
    const offenders: string[] = [];
    for (const root of ROOTS) {
      for (const file of sourceFiles(join(process.cwd(), root))) {
        readFileSync(file, 'utf8')
          .split('\n')
          .forEach((line, index) => {
            if (/throwSite:\s*'[^']*:\d+'/.test(line)) {
              offenders.push(`${relative(process.cwd(), file)}:${index + 1}`);
            }
          });
      }
    }

    expect(
      offenders,
      'throwSite must name a function (file.ts:functionName[:reason]), not a line number — ' +
        'any edit above it silently makes a line number point at unrelated code.',
    ).toEqual([]);
  });
});
