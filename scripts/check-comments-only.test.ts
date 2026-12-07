import { describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { jsxTextValue } from '../src/shared/workflow/code-shape.js';
import { checkRange, compareFile } from './check-comments-only.js';

const same = (before: string, after: string, file = 'a.ts'): boolean => compareFile(file, before, after).ok;

describe('comment-only change check', () => {
  test('accepts removed line, block and trailing comments', () => {
    const before = [
      '/** Header. */',
      'export function f(a: number) {',
      '  // why',
      '  return a + 1; // trailing',
      '}',
      '',
    ].join('\n');
    const after = ['export function f(a: number) {', '  return a + 1;', '}', ''].join('\n');
    expect(same(before, after)).toBe(true);
  });

  test('accepts the layout changes a formatter makes once a comment is gone', () => {
    const before = ['const o = {', '  // only key', '  a: 1,', '};', ''].join('\n');
    expect(same(before, 'const o = { a: 1 };\n')).toBe(true);
  });

  test('accepts parentheses the formatter drops once a comment is gone', () => {
    expect(same('return (\n  // why\n  a.b()\n);\n', 'return a.b();\n')).toBe(true);
    expect(same('type T = (\n  // why\n  string\n);\n', 'type T = string;\n')).toBe(true);
  });

  test('still tells precedence and optional chains apart without parentheses', () => {
    expect(same('x = (a + b) * c;', 'x = a + b * c;')).toBe(false);
    expect(same('x = (a?.b).c;', 'x = a?.b.c;')).toBe(false);
  });

  test('rejects a changed expression, identifier or literal', () => {
    expect(same('return a + 1;', 'return a - 1;')).toBe(false);
    expect(same('f(a);', 'f(b);')).toBe(false);
    expect(same("f('x');", "f('y');")).toBe(false);
    expect(same('const a = 1;', 'let a = 1;')).toBe(false);
    expect(same('a?.b;', 'a.b;')).toBe(false);
    expect(same('const t = String.raw`a\\n`;', 'const t = String.raw`a\\\\n`;')).toBe(false);
  });

  test('rejects a removed block comment that changed automatic semicolon insertion', () => {
    expect(same('function f() {\n  return /* x\n */ 1;\n}\n', 'function f() {\n  return 1;\n}\n')).toBe(false);
    expect(same('let b = a /* x\n */ -1\n', 'let b = a -1\n')).toBe(true);
  });

  test('accepts a removed JSX comment expression', () => {
    const before = ['const v = (', '  <div>', '    {/* note */}', '    <span>a</span>', '  </div>', ');', ''].join(
      '\n',
    );
    const after = ['const v = (', '  <div>', '    <span>a</span>', '  </div>', ');', ''].join('\n');
    expect(same(before, after, 'v.tsx')).toBe(true);
  });

  test('rejects a removed JSX comment that joins two text lines with a space', () => {
    const before = ['const v = (', '  <p>', '    foo', '    {/* c */}', '    bar', '  </p>', ');', ''].join('\n');
    const after = ['const v = (', '  <p>', '    foo', '    bar', '  </p>', ');', ''].join('\n');
    expect(same(before, after, 'v.tsx')).toBe(false);
  });

  test('rejects a removed JSX comment that joins two text children into one', () => {
    expect(same('const v = <C>foo{/* c */}bar</C>;\n', 'const v = <C>foobar</C>;\n', 'v.tsx')).toBe(false);
  });

  test('reads JSX text the way the JSX transform does', () => {
    expect(jsxTextValue('\n    hello\n    world\n  ')).toBe('hello world');
    expect(jsxTextValue('  a  ')).toBe('  a  ');
  });

  test('checks a commit range and rejects new, deleted and non-source files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comments-only-'));
    const git = (...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: root,
        encoding: 'utf8',
      });
    git('init', '--quiet');
    fs.writeFileSync(path.join(root, 'a.ts'), '// c\nexport const a = 1;\n');
    fs.writeFileSync(path.join(root, 'b.ts'), 'export const b = 1;\n');
    fs.writeFileSync(path.join(root, 'n.md'), '# n\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'base');
    const base = git('rev-parse', 'HEAD').trim();
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
    git('commit', '--quiet', '-am', 'comments');
    expect(checkRange(root, base, 'HEAD').every((v) => v.ok)).toBe(true);
    fs.rmSync(path.join(root, 'b.ts'));
    fs.writeFileSync(path.join(root, 'n.md'), '# m\n');
    fs.writeFileSync(path.join(root, 'c.ts'), 'export const c = 1;\n');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'more');
    const failed = checkRange(root, base, 'HEAD')
      .filter((v) => !v.ok)
      .map((v) => v.file);
    expect(failed.sort()).toEqual(['b.ts', 'c.ts', 'n.md']);
  });
});
