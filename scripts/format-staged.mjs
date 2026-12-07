import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const files = git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z')
  .split('\0')
  .filter((file) => /\.ts$/.test(file));

if (files.length) {
  const unstaged = new Set(git('diff', '--name-only', '-z').split('\0'));
  const partial = files.filter((file) => unstaged.has(file));
  if (partial.length) {
    console.error(`Cannot format partially staged files: ${partial.join(', ')}`);
    process.exit(2);
  }
  const prettier = fileURLToPath(new URL('../node_modules/prettier/bin/prettier.cjs', import.meta.url));
  execFileSync(process.execPath, [prettier, '--write', ...files], { stdio: 'inherit' });
  execFileSync('git', ['add', '--', ...files], { stdio: 'inherit' });
}
