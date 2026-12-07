/**
 * Rebuild the local rehearsal from the latest Mac backup of production and
 * start a rehearsal Host on the current commit.
 *
 * Usage: pnpm exec tsx scripts/rehearse.ts [--no-start] [--offline] [--verification-checkout]
 *        pnpm exec tsx scripts/rehearse.ts --release
 *
 * It first runs the daily backup pull, which does nothing when today's pull
 * already happened; --offline skips the pull but still requires a completed backup.
 * --verification-checkout rehearses this checkout although storage-roots.json
 * names another canonical checkout; --release stops that Host and removes the
 * checkout from the declaration again.
 * The rebuild itself is scripts/lib/rehearsal-rebuild.ts.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { rebuildRehearsal, releaseRehearsalCheckout, type RehearsalCommandOptions } from './lib/rehearsal-rebuild.js';

const codeRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function hostProcessRunning(checkout: string): boolean {
  try {
    execFileSync('pgrep', ['-f', path.join(checkout, 'dist', 'index.js')], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const commands: RehearsalCommandOptions = {
  home: os.homedir(),
  run: (command, args, cwd) =>
    execFileSync(command, args, { cwd, env: { ...process.env, PWD: cwd }, stdio: 'inherit' }),
  hostProcessRunning,
  log: (message) => console.log(`==> ${message}`),
};

async function main(): Promise<void> {
  if (process.argv.includes('--release')) {
    releaseRehearsalCheckout(commands);
    return;
  }
  await rebuildRehearsal({
    ...commands,
    codeRoot,
    verificationCheckout: process.argv.includes('--verification-checkout'),
    offline: process.argv.includes('--offline'),
    noStart: process.argv.includes('--no-start'),
  });
}

main().catch((error: unknown) => {
  console.error(`rehearse failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
