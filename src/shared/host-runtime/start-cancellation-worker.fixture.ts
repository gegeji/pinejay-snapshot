import process from 'node:process';

import { beginHostStartCancellation, clearHostStartCancellation } from './start-cancellation.js';

const [dataDir, operation, installId] = process.argv.slice(2);
if (!dataDir || !installId || (operation !== 'begin' && operation !== 'clear')) {
  process.stderr.write('invalid cancellation worker arguments\n');
  process.exit(2);
}

process.stdout.write('ready\n');
process.stdin.once('data', () => {
  try {
    if (operation === 'begin') beginHostStartCancellation(dataDir, installId);
    else clearHostStartCancellation(dataDir, installId);
    process.stdout.write('done\n');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
});
