import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
const formatter = path.resolve('scripts/format-staged.mjs');
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'format-staged-'));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init');
  fs.writeFileSync(path.join(root, 'a.ts'), 'const a=1;\n');
  fs.writeFileSync(path.join(root, 'b.ts'), 'const b=1;\n');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture');
  return { root, git };
}
afterEach(() => roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true })));
it('formats and stages only this commit while leaving another file unchanged', () => {
  const { root, git } = fixture();
  fs.writeFileSync(path.join(root, 'a.ts'), 'const a=2;\n');
  fs.writeFileSync(path.join(root, 'b.ts'), 'const b=3;\n');
  git('add', 'a.ts');
  expect(spawnSync(process.execPath, [formatter], { cwd: root }).status).toBe(0);
  expect(git('show', ':a.ts')).toBe('const a = 2;\n');
  expect(fs.readFileSync(path.join(root, 'b.ts'), 'utf8')).toBe('const b=3;\n');
  expect(git('show', ':b.ts')).toBe('const b=1;\n');
});
it('leaves both index and working copy untouched when a staged file has unstaged work', () => {
  const { root, git } = fixture();
  fs.writeFileSync(path.join(root, 'a.ts'), 'const a=2;\n');
  git('add', 'a.ts');
  fs.writeFileSync(path.join(root, 'a.ts'), 'const a=3;\n');
  const result = spawnSync(process.execPath, [formatter], { cwd: root, encoding: 'utf8' });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('partially staged');
  expect(git('show', ':a.ts')).toBe('const a=2;\n');
  expect(fs.readFileSync(path.join(root, 'a.ts'), 'utf8')).toBe('const a=3;\n');
});
