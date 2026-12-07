import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const BASELINE_PATH = path.join(REPO_ROOT, 'architecture', 'env-consumers.json');
const SCAN_DIRS = ['src', 'scripts', 'setup'];

const ENV_FILE_READER = /\breadEnvFile\s*\(|['"`]\.env['"`]/;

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
      else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
        out.push(path.relative(REPO_ROOT, full));
      }
    }
  }
  return out.sort();
}

interface EnvConsumerBaseline {
  consumers: string[];
  migrationReaders?: { files: string[] };
}

function baseline(): EnvConsumerBaseline {
  return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')) as EnvConsumerBaseline;
}

function currentConsumers(): string[] {
  const migrationReaders = new Set(baseline().migrationReaders?.files ?? []);
  return sourceFiles().filter((file) => {
    if (migrationReaders.has(file)) return false;
    const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    return text.split('\n').some((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && ENV_FILE_READER.test(line));
  });
}

describe('checkout .env consumers', () => {
  it('has a recorded baseline', () => {
    expect(fs.existsSync(BASELINE_PATH)).toBe(true);
  });

  it('never grows', () => {
    const recorded = baseline();
    const current = currentConsumers();
    const added = current.filter((file) => !recorded.consumers.includes(file));

    expect(added).toEqual([]);
  });

  it('reports files that have been retired, so the baseline can be tightened', () => {
    const recorded = baseline();
    const current = currentConsumers();
    const retired = recorded.consumers.filter((file) => !current.includes(file));

    if (retired.length > 0) {
      console.log(`checkout .env consumers retired since the baseline: ${retired.join(', ')}`);
    }
    expect(current.length).toBeLessThanOrEqual(recorded.consumers.length);
  });
});
