import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

import { listSourceFiles, sourceFragments, type Fragment } from './source-comments.js';

const ROOTS = ['src', 'web/src', 'web/e2e', 'container/agent-runner/src', 'tests', 'scripts', 'setup'];
const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts']);
const BASELINE_PATH = 'tests/lint/comment-lines.baseline.json';
const DIRECTIVE = /^(?:\/\/|\/\*)\s*(?:eslint-|@ts-|prettier-ignore|c8 |v8 ignore)|^\/\/\/\s*<reference/;

export function commentLines(fragments: Fragment[]): number {
  let lines = 0;
  for (const { text } of fragments) {
    if (!text.startsWith('//') && !text.startsWith('/*')) continue;
    if (DIRECTIVE.test(text)) continue;
    lines += text.split('\n').length;
  }
  return lines;
}

function scan(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const root of ROOTS) {
    if (!existsSync(root)) continue;
    for (const file of listSourceFiles(root, EXTENSIONS)) {
      const n = commentLines(sourceFragments(file));
      if (n > 0) counts.set(relative(process.cwd(), file), n);
    }
  }
  return counts;
}

function readBaseline(): Record<string, number> {
  return (JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as { files: Record<string, number> }).files;
}

function writeBaseline(counts: Map<string, number>): void {
  const files = Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(BASELINE_PATH, `${JSON.stringify({ files }, null, 2)}\n`);
}

export function describeCommentLineRules(): void {
  describe('comment lines per file only go down', () => {
    it('stays within the per-file baseline', { timeout: 60_000 }, () => {
      const counts = scan();

      if (process.env.UPDATE_COMMENT_LINE_BASELINE === '1') {
        const recorded = existsSync(BASELINE_PATH) ? readBaseline() : null;
        const raised = recorded ? [...counts.entries()].filter(([file, n]) => n > (recorded[file] ?? 0)) : [];
        expect(raised, 'The baseline update only lowers counts; delete the new comments instead.').toEqual([]);
        writeBaseline(counts);
        return;
      }

      expect(existsSync(BASELINE_PATH), `${BASELINE_PATH} is missing`).toBe(true);
      const recorded = readBaseline();
      const over = [...counts.entries()]
        .filter(([file, n]) => n > (recorded[file] ?? 0))
        .map(([file, n]) => `${file}: ${n} comment lines, baseline ${recorded[file] ?? 0}`);
      expect(
        over,
        'Code explains itself through names, types and tests; the reason for a change goes in the commit message. See the comment rules in CLAUDE.md.',
      ).toEqual([]);

      const stale = Object.entries(recorded)
        .filter(([file, n]) => (counts.get(file) ?? 0) < n)
        .map(([file, n]) => `${file}: baseline ${n}, now ${counts.get(file) ?? 0}`);
      expect(stale, 'Comment lines went down; lower the baseline with UPDATE_COMMENT_LINE_BASELINE=1.').toEqual([]);
    });

    it.skipIf(!existsSync('.git-blame-ignore-revs'))('lists only full commit ids in .git-blame-ignore-revs', () => {
      const entries = readFileSync('.git-blame-ignore-revs', 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
      expect(entries.filter((line) => !/^[0-9a-f]{40}$/.test(line))).toEqual([]);
    });

    it('counts comment lines and skips lint directives', () => {
      const f = (text: string): Fragment => ({ line: 1, text });
      expect(commentLines([f('// one'), f('/**\n * two\n */'), f('a test title')])).toBe(4);
      expect(commentLines([f('// eslint-disable-next-line no-console'), f('// prettier-ignore')])).toBe(0);
    });
  });
}
