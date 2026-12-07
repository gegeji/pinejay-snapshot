import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { assertOutsideCheckout, formatMapping, inferPairs, lostRevisions, parseMapping } from './revision-remap.js';
import type { WorkExecution, WorkItem } from './types.js';

const OLD = (n: number) =>
  String(n)
    .repeat(40)
    .slice(0, 40)
    .replace(/[^0-9]/g, '0');
let repo: string;
let outside: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const commitAt = (iso: string, file: string, message: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), `${message}\n`);
  git('add', file);
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', message], {
    cwd: repo,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Contributor',
      GIT_AUTHOR_EMAIL: 'c@example.test',
      GIT_COMMITTER_NAME: 'Contributor',
      GIT_COMMITTER_EMAIL: 'c@example.test',
      GIT_AUTHOR_DATE: iso,
      GIT_COMMITTER_DATE: iso,
    },
  });
  return git('rev-parse', 'HEAD');
};
const item = (id: string, revision: string, scope: string[]): WorkItem =>
  ({
    id,
    kind: 'bug',
    status: 'observation-expired',
    revision,
    verificationRevision: revision,
    design: { size: 'small', scope, plan: 'fix', topic: id },
  }) as unknown as WorkItem;
const implementation = (itemId: string, revision: string, startedAt: string, finishedAt: string): WorkExecution =>
  ({
    id: `${itemId}-impl`,
    itemId,
    role: 'implementation',
    status: 'completed',
    startedAt,
    finishedAt,
    report: { summary: 'done', changes: [], evidence: [], remaining: [], revision, usage: {} },
  }) as unknown as WorkExecution;

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'revision-remap-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'revision-remap-outside-'));
  git('init', '-q', '-b', 'main');
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

it('reads filter-repo style maps, ignores comments and drops conflicting lines', () => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const c = 'c'.repeat(40);
  const parsed = parseMapping(`old new\n# note\n${a} ${b}  # reviewed\n# ${b} ${c}\n${c} ${a}\n${c} ${b}\n`);
  expect([...parsed.pairs]).toEqual([[a, b]]);
  expect(parsed.conflicts).toEqual([c]);
  expect(parsed.source).toBe('mapping-file');
  expect(parsed.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(parseMapping(`# source: auto-pair\n${a} ${b}\n`).source).toBe('auto-pair');
  expect(() => parseMapping(`${a} short\n`)).toThrow('line 1');
});

it('refuses map files inside a checkout of the repository', () => {
  commitAt('2026-10-01T00:00:00Z', 'README.md', 'base');
  expect(() => assertOutsideCheckout(path.join(repo, 'map.txt'), repo)).toThrow('outside the product Git');
  expect(assertOutsideCheckout(path.join(outside, 'map.txt'), repo)).toBe(
    path.join(fs.realpathSync(outside), 'map.txt'),
  );
});

it('pairs a single scoped commit inside the implementation window and leaves ambiguity to the reviewer', () => {
  commitAt('2026-10-01T00:00:00Z', 'README.md', 'base');
  const unique = commitAt('2026-10-03T06:59:17Z', 'src/word/extension.ts', 'feat(word): move into an extension');
  commitAt('2026-10-03T07:04:00Z', 'src/word/log.json', 'chore(workflow): record integration (DEV-unique)');
  git('switch', '-q', '-c', 'side');
  commitAt('2026-10-04T08:00:00Z', 'src/chron/a.ts', 'feat(chron): side line');
  git('switch', '-q', 'main');
  commitAt('2026-10-04T08:05:00Z', 'src/chron/b.ts', 'feat(chron): main line');
  commitAt('2026-10-05T08:00:00Z', 'src/feed/a.ts', 'feat(feed): first step');
  const chainTip = commitAt('2026-10-05T08:05:00Z', 'src/feed/b.ts', 'feat(feed): second step');
  commitAt('2026-10-06T08:00:00Z', 'src/misc/a.ts', 'chore: unrelated');
  const named = commitAt('2026-10-06T08:02:00Z', 'src/misc/b.ts', 'fix(misc): repair it (DEV-named)');
  const implemented = commitAt('2026-10-07T08:00:00Z', 'src/review/a.ts', 'feat(review): implement');
  commitAt('2026-10-07T08:30:00Z', 'src/review/b.ts', 'fix(review): address review');
  const reviewed = commitAt('2026-10-07T08:40:00Z', 'src/review/c.ts', 'chore: integrate review fix');
  const items = [
    item('DEV-unique', OLD(1), ['src/word/']),
    item('DEV-multi', OLD(2), ['src/chron/']),
    item('DEV-none', OLD(3), ['src/other/']),
    item('DEV-chain', OLD(4), ['src/feed/']),
    item('DEV-named', OLD(5), ['src/elsewhere/']),
    { ...item('DEV-review', OLD(6), ['src/review/']), verificationRevision: OLD(7) },
  ];
  const executions = [
    implementation('DEV-unique', OLD(1), '2026-10-03T06:43:57Z', '2026-10-03T06:59:50Z'),
    implementation('DEV-multi', OLD(2), '2026-10-04T07:50:00Z', '2026-10-04T08:10:00Z'),
    implementation('DEV-none', OLD(3), '2026-10-09T00:00:00Z', '2026-10-09T00:30:00Z'),
    implementation('DEV-chain', OLD(4), '2026-10-05T07:50:00Z', '2026-10-05T08:10:00Z'),
    implementation('DEV-named', OLD(5), '2026-10-06T07:50:00Z', '2026-10-06T08:10:00Z'),
    implementation('DEV-review', OLD(6), '2026-10-07T07:50:00Z', '2026-10-07T08:05:00Z'),
    {
      ...implementation('DEV-review', OLD(7), '2026-10-07T09:00:00Z', '2026-10-07T09:10:00Z'),
      id: 'DEV-review-verify',
      role: 'verification',
    } as WorkExecution,
  ];
  const lost = lostRevisions(items, () => false);
  expect(lost).toHaveLength(7);
  expect(lost[0].items[0].fields).toEqual(['revision', 'verificationRevision']);
  const pairs = inferPairs(lost, items, executions, git);
  const byItem = Object.fromEntries(pairs.map((pair) => [pair.items[0], pair]));
  expect(byItem['DEV-unique']).toMatchObject({ confidence: 'high', to: unique });
  expect(byItem['DEV-unique'].basis.join('\n')).toContain('src/word/extension.ts');
  expect(byItem['DEV-multi']).toMatchObject({ confidence: 'low', to: null });
  expect(byItem['DEV-multi'].candidates).toHaveLength(2);
  expect(byItem['DEV-none']).toMatchObject({ confidence: 'none', to: null });
  expect(byItem['DEV-chain']).toMatchObject({ confidence: 'high', to: chainTip });
  expect(byItem['DEV-chain'].basis.join('\n')).toContain('祖先');
  expect(byItem['DEV-named']).toMatchObject({ confidence: 'medium', to: named });
  expect(byItem['DEV-named'].basis.join('\n')).toContain('事项编号');
  const review = Object.fromEntries(pairs.filter((pair) => pair.items[0] === 'DEV-review').map((p) => [p.from, p]));
  expect(review[OLD(6)]).toMatchObject({ confidence: 'high', to: implemented });
  expect(review[OLD(7)]).toMatchObject({ confidence: 'medium', to: reviewed });
  expect(review[OLD(7)].basis.join('\n')).toContain('验收');

  const map = formatMapping(pairs, '2026-10-24T00:00:00Z');
  const parsed = parseMapping(map);
  expect(parsed.source).toBe('auto-pair');
  expect([...parsed.pairs].sort()).toEqual(
    [
      [OLD(1), unique],
      [OLD(4), chainTip],
      [OLD(5), named],
      [OLD(6), implemented],
      [OLD(7), reviewed],
    ].sort(),
  );
  expect(map).toContain('## 冲突');
  expect(map).toContain('## 未配对');
});
