#!/usr/bin/env tsx

import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';

import {
  createArchitectureBaseline,
  runArchitectureCheck,
  serializeArchitectureBaseline,
} from '../src/shared/workflow/architecture-check.js';
import { resultToExitCode } from '../src/shared/workflow/checks.js';

function valueAfter(argv: string[], flag: string): string | null {
  const index = argv.indexOf(flag);
  return index === -1 ? null : (argv[index + 1] ?? null);
}

const argv = process.argv.slice(2);
const sourceView = argv.includes('--index') ? 'index' : 'worktree';

if (argv.includes('--print-baseline')) {
  process.stdout.write(serializeArchitectureBaseline(createArchitectureBaseline(process.cwd(), sourceView)));
} else if (argv.includes('--write-baseline')) {
  const baselinePath = path.join(process.cwd(), 'architecture/import-baseline.json');
  fs.writeFileSync(baselinePath, serializeArchitectureBaseline(createArchitectureBaseline(process.cwd(), sourceView)));
  console.log(`wrote ${baselinePath}`);
} else {
  const run = runArchitectureCheck({
    root: process.cwd(),
    sourceView,
    baseRef: valueAfter(argv, '--against') ?? 'HEAD',
    rejectUnstagedCheckerChanges: argv.includes('--reject-unstaged-checker-changes'),
  });

  if (argv.includes('--report')) console.log(run.report || run.result.reason);
  else console.log(run.result.reason);
  process.exitCode = resultToExitCode(run.result);
}
