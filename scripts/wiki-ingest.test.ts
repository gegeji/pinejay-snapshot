import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const script = fileURLToPath(new URL('./wiki-ingest.ts', import.meta.url));

it.each(['missing', 'denied'] as const)('reports a %s token file in one line', (kind) => {
  const dir = mkdtempSync(join(tmpdir(), 'wiki-ingest-'));
  try {
    const file = join(dir, 'token');
    const nodeArgs: string[] = [];
    if (kind === 'denied') {
      writeFileSync(file, 'synthetic-token');
      nodeArgs.push('--permission', `--allow-fs-read=${script}`);
    }
    const result = spawnSync(process.execPath, [...nodeArgs, script, 'status', 'sample'], {
      encoding: 'utf8',
      env: { PINEJAY_WIKI_INGEST_TOKEN_FILE: file },
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(result.stderr).toContain(file);
    expect(result.stderr).toMatch(kind === 'missing' ? /does not exist/i : /permission denied/i);
    expect(result.stderr).not.toContain('synthetic-token');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
