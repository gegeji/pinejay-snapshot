import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

const ALLOWED = [
  /^src\/db\/migrations\//,
  /^src\/db\/agent-groups\.ts$/,
  /^src\/groups-host\/provider-config\.ts$/,
  /^src\/groups-host\/provider-resolution\.ts$/,
  /^src\/types\.ts$/,
  /\.test\.ts$/,
  /^tests\//,
];

const SCAN_DIRS = ['src', 'scripts', 'setup'];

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
      else if (entry.name.endsWith('.ts')) out.push(path.relative(REPO_ROOT, full));
    }
  }
  return out.sort();
}

describe('retired group-level provider columns', () => {
  it('has no production reader that ranks agent_groups.agent_provider', () => {
    const pattern = /\bagentGroup\.agent_provider\b|\bagent_groups\.agent_provider\b/;
    const offenders = sourceFiles().filter((file) => {
      if (ALLOWED.some((re) => re.test(file))) return false;
      return fs
        .readFileSync(path.join(REPO_ROOT, file), 'utf8')
        .split('\n')
        .some((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && pattern.test(line));
    });

    expect(offenders).toEqual([]);
  });

  it('keeps the three-argument provider ranking gone', () => {
    const offenders = sourceFiles().filter((file) => {
      if (/\.test\.ts$/.test(file)) return false;
      return fs
        .readFileSync(path.join(REPO_ROOT, file), 'utf8')
        .split('\n')
        .some((line) => /resolveProviderName\([^)\n]*,[^)\n]*,[^)\n]*\)/.test(line));
    });

    expect(offenders).toEqual([]);
  });

  it('still allows the per-session pin, which is a different column', () => {
    const users = sourceFiles().filter((file) =>
      /\bsession\.agent_provider\b|\bsessions\.agent_provider\b/.test(
        fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'),
      ),
    );

    expect(users.length).toBeGreaterThan(0);
  });
});
