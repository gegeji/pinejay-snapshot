import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

import { listSourceFiles, sourceFragments, testTitleFragments, type Fragment } from './source-comments.js';

const ROOTS = ['src', 'container/agent-runner/src', 'tests'];
const EXTENSIONS = new Set(['.ts', '.tsx']);
const BASELINE_PATH = 'tests/lint/no-incident-comments.baseline.json';
const SELF = 'tests/lint/incident-comments.ts';

const RULES: Array<{ kind: string; pattern: RegExp }> = [
  { kind: 'date', pattern: /\b20\d\d-[01]\d\b/ },
  { kind: 'work item id', pattern: /\b(?:DEV|BUG|TESTFAIL|DEBT|FEAT|OPS|PLAN|KFT)-[0-9A-Za-z]/ },
  { kind: 'incident narrative', pattern: /\bincidents?\b|\bregression guard\b|\b[\w-]+ fix\)/i },
  { kind: 'issue reference', pattern: /\(#\d{2,5}\)/ },
];

const ALLOWED: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /anthropic-version|\b2023-06-01\b/, reason: 'Anthropic API version string' },
];

interface Baseline {
  files: Record<string, number>;
}

function violationsIn(fragments: Fragment[]): Array<Fragment & { kind: string }> {
  const found: Array<Fragment & { kind: string }> = [];
  for (const fragment of fragments) {
    if (ALLOWED.some(({ pattern }) => pattern.test(fragment.text))) continue;
    for (const { kind, pattern } of RULES) {
      if (pattern.test(fragment.text)) found.push({ ...fragment, kind });
    }
  }
  return found;
}

function scan(): Map<string, string[]> {
  const byFile = new Map<string, string[]>();
  for (const root of ROOTS) {
    for (const file of listSourceFiles(root, EXTENSIONS)) {
      if (relative(process.cwd(), file) === SELF) continue;
      const found = violationsIn(sourceFragments(file));
      if (found.length === 0) continue;
      const name = relative(process.cwd(), file);
      byFile.set(
        name,
        found.map((v) => `${name}:${v.line}: ${v.kind}: ${v.text.trim().split('\n')[0]}`),
      );
    }
  }
  return byFile;
}

function readBaseline(): Baseline {
  return JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Baseline;
}

function writeBaseline(counts: Map<string, number>): void {
  const files = Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(BASELINE_PATH, `${JSON.stringify({ files }, null, 2)}\n`);
}

export function describeIncidentCommentRules(): void {
  describe('comments and test titles carry no dates, work item ids or incident narratives', () => {
    it('stays within the per-file baseline, which only goes down', { timeout: 60_000 }, () => {
      const current = scan();
      const counts = new Map([...current.entries()].map(([file, list]) => [file, list.length]));

      if (process.env.UPDATE_INCIDENT_COMMENT_BASELINE === '1') {
        const recorded = existsSync(BASELINE_PATH) ? readBaseline().files : null;
        const raised = recorded ? [...counts.entries()].filter(([file, n]) => n > (recorded[file] ?? 0)) : [];
        expect(raised, 'The baseline update only lowers counts; remove the new violations instead.').toEqual([]);
        writeBaseline(counts);
        return;
      }

      expect(existsSync(BASELINE_PATH), `${BASELINE_PATH} is missing`).toBe(true);
      const recorded = readBaseline().files;

      const over = [...counts.entries()]
        .filter(([file, n]) => n > (recorded[file] ?? 0))
        .flatMap(([file]) => current.get(file) ?? []);
      expect(
        over,
        'Write the rule itself in comments and test titles. History stays in Git; register an open problem as a work item.',
      ).toEqual([]);

      const stale = Object.entries(recorded)
        .filter(([file, n]) => (counts.get(file) ?? 0) < n)
        .map(([file, n]) => `${file}: baseline ${n}, now ${counts.get(file) ?? 0}`);
      expect(stale, 'Counts went down; lower the baseline with UPDATE_INCIDENT_COMMENT_BASELINE=1.').toEqual([]);
    });

    it('recognizes each rule and the allowed external format', () => {
      const year = '20' + '26';
      const sample = (text: string): Fragment => ({ line: 1, text });
      expect(violationsIn([sample(`// fixed on ${year}-07-05`)]).map((v) => v.kind)).toEqual(['date']);
      expect(violationsIn([sample(`// since ${year}-07`)]).map((v) => v.kind)).toEqual(['date']);
      expect(violationsIn([sample('// rejects YYYY-02-30 and 1999-02-30')])).toEqual([]);
      expect(violationsIn([sample('// see ' + 'DEV' + '-e769634f')]).map((v) => v.kind)).toEqual(['work item id']);
      expect(violationsIn([sample('// ' + 'Incident' + ': replies dropped')]).map((v) => v.kind)).toEqual([
        'incident narrative',
      ]);
      expect(violationsIn([sample('// (curator-zombie ' + 'fix)')]).map((v) => v.kind)).toEqual(['incident narrative']);
      expect(violationsIn([sample('// anthropic-version header value')])).toEqual([]);
      expect(violationsIn([sample('// Replies stay in the thread.')])).toEqual([]);
    });

    it('reads test titles from plain calls and from multi-line .each tables', () => {
      const source = [
        "describe('outer', () => {",
        "  it.only('plain title', () => {});",
        '  it.each([',
        "    ['a', 1],",
        "  ])('table title %s', () => {});",
        '  test.skip.each([1])(`template title`, () => {});',
        "  it.skipIf(process.env.CI)('conditional title', () => {});",
        "  describe.runIf(true)('run-if title', () => {});",
        "  it.each`a | b`('tagged table title', () => {});",
        "  helper('not a title');",
        '});',
      ].join('\n');
      expect(testTitleFragments(source, 'sample.test.ts')).toEqual([
        { line: 1, text: 'outer' },
        { line: 2, text: 'plain title' },
        { line: 5, text: 'table title %s' },
        { line: 6, text: 'template title' },
        { line: 7, text: 'conditional title' },
        { line: 8, text: 'run-if title' },
        { line: 9, text: 'tagged table title' },
      ]);
    });
  });
}
