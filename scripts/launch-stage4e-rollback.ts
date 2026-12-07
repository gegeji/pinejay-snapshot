#!/usr/bin/env tsx
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  canonicalOrdinaryProjectRoot,
  ordinarySingletonFile,
  sanitizedMaintenanceEnvironment,
} from '../src/shared/host-runtime/maintenance-command.js';
import { createHostMaintenanceCapability } from '../src/shared/host-runtime/maintenance-lock.js';
import { MAINTENANCE_CAPABILITY_ENV } from '../src/shared/host-runtime/process-identity.js';

function requiredValue(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

const argv = process.argv.slice(2);
if (argv.length !== 2 || argv[0] !== '--project-root') {
  throw new Error('Stage 4e rollback launcher accepts only --project-root');
}
const projectRoot = canonicalOrdinaryProjectRoot(requiredValue(argv, '--project-root'));
const launcher = ordinarySingletonFile(
  path.join(projectRoot, 'scripts', 'launch-stage4e-rollback.ts'),
  'Stage 4e rollback launcher',
);
if (launcher !== fileURLToPath(import.meta.url)) {
  throw new Error('Stage 4e rollback launcher must run from its own canonical project root');
}
const workerPath = ordinarySingletonFile(
  path.join(projectRoot, 'scripts', 'run-stage4e-rollback.ts'),
  'Stage 4e rollback worker',
);
const capability = createHostMaintenanceCapability();
const workerEnv: NodeJS.ProcessEnv = {
  ...sanitizedMaintenanceEnvironment(),
  [MAINTENANCE_CAPABILITY_ENV]: capability,
};
const worker = spawn(process.execPath, ['--import', 'tsx', workerPath, '--project-root', projectRoot], {
  cwd: projectRoot,
  detached: true,
  stdio: 'inherit',
  env: workerEnv,
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.once(signal, () => worker.kill(signal));
}

worker.once('error', (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
worker.once('exit', (code, signal) => {
  if (signal) {
    process.stderr.write(`Stage 4e rollback worker exited from ${signal}\n`);
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});
