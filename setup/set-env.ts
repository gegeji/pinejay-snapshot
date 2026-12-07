import fs from 'fs';
import path from 'path';

import { log } from '../src/shared/log.js';
import { emitStatus } from './status.js';

export async function run(args: string[]): Promise<void> {
  if (args.includes('--sync-container')) {
    throw new Error('--sync-container was retired; the root .env must remain host-only');
  }

  const keyIdx = args.indexOf('--key');
  const valueIdx = args.indexOf('--value');

  if (keyIdx === -1 || !args[keyIdx + 1]) {
    throw new Error('--key <KEY> is required');
  }
  if (valueIdx === -1 || args[valueIdx + 1] === undefined) {
    throw new Error('--value <VALUE> is required');
  }

  const key = args[keyIdx + 1];
  const value = args[valueIdx + 1];

  if (!/^[A-Z][A-Z0-9_]*$/.test(key)) {
    throw new Error(`Invalid env key: ${key} (must be UPPER_SNAKE_CASE)`);
  }

  const projectRoot = process.cwd();
  const envFile = path.join(projectRoot, '.env');

  let content = '';
  if (fs.existsSync(envFile)) {
    content = fs.readFileSync(envFile, 'utf-8');
  }

  const lineRegex = new RegExp(`^${key}=.*$`, 'm');
  const newLine = `${key}=${value}`;
  const existed = lineRegex.test(content);

  if (existed) {
    // Replacer as a function, not a plain string: String.replace() treats a
    // string replacement specially (`$&`, `$1`, `$$`, ...), so a token value
    // that happens to contain a literal `$` (common in generated secrets)
    // would otherwise get silently mangled instead of written verbatim.
    content = content.replace(lineRegex, () => newLine);
  } else {
    const sep = content && !content.endsWith('\n') ? '\n' : '';
    content = content + sep + newLine + '\n';
  }

  fs.writeFileSync(envFile, content);
  log.info('Updated .env', { key, existed });

  emitStatus('SET_ENV', {
    KEY: key,
    EXISTED: existed,
    STATUS: 'success',
  });
}
