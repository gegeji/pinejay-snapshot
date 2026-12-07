import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const CONTAINER_SRC = 'container/agent-runner/src';

const FILE_ALLOWLIST: Record<string, number> = {
  'chronicle-query.ts': 0,
  'chronicle-enqueue.ts': 0,
  'chronicle-trace-complete.ts': 0,
  'chronicle/auto-ingest.ts': 0,
};

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) {
      out.push(...listFilesRecursive(p));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(p);
    }
  }
  return out;
}

describe('chronicle.db cross-mount drift guard', () => {
  it('no container source opens chronicle.db via new Database / sqlite3 / fs.open', () => {
    const files = listFilesRecursive(CONTAINER_SRC);
    const violations: Array<{ file: string; line: number; text: string }> = [];
    const violationPatterns: RegExp[] = [
      /new\s+Database\s*\([^)]*chronicle\.db/,
      /Database\.open\s*\([^)]*chronicle\.db/,
      /fs\.(open|openSync|createReadStream|createWriteStream)\s*\([^)]*chronicle\.db/,
      /['"`]\/workspace\/agent\/chronicle\.db['"`]/,
    ];

    for (const file of files) {
      const text = readFileSync(file, 'utf-8');
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
        for (const pattern of violationPatterns) {
          if (pattern.test(line)) {
            violations.push({ file: relative(process.cwd(), file), line: i + 1, text: line.trim() });
            break;
          }
        }
      }
    }

    expect(
      violations,
      `Container source opens chronicle.db directly — violates I-5/I-6.\n` +
        `All container-side chronicle access must go through agent-runner /enqueue or /query:\n` +
        violations.map((v) => `  ${v.file}:${v.line}: ${v.text}`).join('\n'),
    ).toEqual([]);
  });

  it('allowlisted files have not grown new chronicle.db references', () => {
    const files = listFilesRecursive(CONTAINER_SRC);
    const issues: string[] = [];
    for (const file of files) {
      const rel = relative(CONTAINER_SRC, file);
      if (!(rel in FILE_ALLOWLIST)) continue;
      const text = readFileSync(file, 'utf-8');
      const matches = (text.match(/chronicle\.db/g) ?? []).length;
      const expected = FILE_ALLOWLIST[rel];
      if (matches > expected + 12) {
        issues.push(
          `${rel}: ${matches} mentions of "chronicle.db" — possibly a new code path? (expected ≤ ${expected + 12})`,
        );
      }
    }
    expect(issues, issues.join('\n')).toEqual([]);
  });
});
