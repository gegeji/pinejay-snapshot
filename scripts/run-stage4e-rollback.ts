#!/usr/bin/env tsx
import path from 'node:path';

import { STAGE4D_ROLLBACK_COMMIT, type RollbackCommandVector } from '../src/shared/host-runtime/rollback-command.js';
import { executeStage4eRollback } from './lib/stage4e-rollback.js';

function requiredValue(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

const argv = process.argv.slice(2);
if (argv.length !== 2 || argv[0] !== '--project-root') {
  throw new Error('Stage 4e rollback worker accepts only --project-root');
}
const projectRoot = path.resolve(requiredValue(argv, '--project-root'));
const codeCommand: RollbackCommandVector = [
  'git',
  '-c',
  'core.hooksPath=/dev/null',
  'switch',
  '--detach',
  STAGE4D_ROLLBACK_COMMIT,
];
const buildCommand: RollbackCommandVector = ['build'];

await executeStage4eRollback(projectRoot, codeCommand, buildCommand);
process.stderr.write('Stage 4e rollback code and build commands completed; NanoClaw remains stopped.\n');
