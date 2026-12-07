import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { codeShape } from '../src/shared/workflow/code-shape.js';

const CHECKED = /\.(?:[cm]?[jt]sx?)$/;

export interface FileVerdict {
  file: string;
  ok: boolean;
  reason?: string;
}

function firstDifference(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  for (let index = 0; index < limit; index++) if (a[index] !== b[index]) return index;
  return limit;
}

export function compareFile(file: string, before: string, after: string): FileVerdict {
  const a = codeShape(before, file);
  const b = codeShape(after, file);
  if (a === b) return { file, ok: true };
  const at = firstDifference(a, b);
  const window = (s: string): string => s.slice(Math.max(0, at - 80), at + 80);
  return { file, ok: false, reason: `code differs near\n  before: ${window(a)}\n  after:  ${window(b)}` };
}

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
}

export function checkRange(root: string, base: string, head: string): FileVerdict[] {
  const entries = git(root, ['diff', '--name-status', '--no-renames', base, head, '--'])
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t') as [string, string]);
  return entries.map(([status, file]) => {
    if (status !== 'M') return { file, ok: false, reason: `status ${status}: only modified files may appear` };
    if (!CHECKED.test(file)) return { file, ok: false, reason: 'not a JavaScript or TypeScript source file' };
    return compareFile(file, git(root, ['show', `${base}:${file}`]), git(root, ['show', `${head}:${file}`]));
  });
}

export function main(argv: string[]): number {
  const args = argv.filter((arg) => !arg.startsWith('--'));
  const allowed = argv.filter((arg) => arg.startsWith('--allow=')).map((arg) => arg.slice('--allow='.length));
  const [base, head = 'HEAD'] = args;
  if (!base) {
    console.error('usage: tsx scripts/check-comments-only.ts <base> [head] [--allow=<path>]');
    return 2;
  }
  const verdicts = checkRange(process.cwd(), base, head).filter((v) => v.ok || !allowed.includes(v.file));
  const failed = verdicts.filter((v) => !v.ok);
  for (const v of failed) console.error(`${v.file}: ${v.reason}`);
  console.log(
    `${verdicts.length - failed.length} of ${verdicts.length} changed files differ only in comments and layout`,
  );
  return failed.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main(process.argv.slice(2)));
