import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const BASELINE_PATH = path.join(REPO_ROOT, 'architecture', 'checkout-runtime-paths.json');
const SCAN_DIRS = ['src', 'scripts', 'setup'];

const CHECKOUT_PATH =
  /path\.(join|resolve)\(\s*(REPO_ROOT|PROJECT_ROOT|projectRoot|repoRoot|root|checkout)\s*,\s*['"](data|groups)['"]/;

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
      else if (/\.ts$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
        out.push(path.relative(REPO_ROOT, full));
      }
    }
  }
  return out.sort();
}

function currentOffenders(): string[] {
  return sourceFiles().filter((file) =>
    fs
      .readFileSync(path.join(REPO_ROOT, file), 'utf8')
      .split('\n')
      .some((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && CHECKOUT_PATH.test(line)),
  );
}

describe('checkout-root runtime paths', () => {
  it('has a recorded baseline', () => {
    expect(fs.existsSync(BASELINE_PATH)).toBe(true);
  });

  it('never grows', () => {
    const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')) as { files: string[] };
    const added = currentOffenders().filter((file) => !baseline.files.includes(file));

    expect(added).toEqual([]);
  });

  it('keeps the host lifecycle files out of the baseline entirely', () => {
    const lifecycle = [
      'setup/service.ts',
      'scripts/inject-test.ts',
      'scripts/hold-host-maintenance.ts',
      'src/host-runtime/control-cli.ts',
      'src/shared/host-runtime/maintenance-lock.ts',
      'src/host-lifecycle/supervisor-preflight.ts',
    ];
    const offenders = currentOffenders();

    expect(lifecycle.filter((file) => offenders.includes(file))).toEqual([]);
  });

  it('reports files that have been fixed, so the baseline can be tightened', () => {
    const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')) as { files: string[] };
    const current = currentOffenders();
    const fixed = baseline.files.filter((file) => !current.includes(file));
    if (fixed.length > 0) console.log(`checkout-root path users fixed since the baseline: ${fixed.join(', ')}`);

    expect(current.length).toBeLessThanOrEqual(baseline.files.length);
  });
});
