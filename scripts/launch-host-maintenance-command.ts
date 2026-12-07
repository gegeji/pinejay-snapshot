#!/usr/bin/env tsx
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHostMaintenanceCapability } from '../src/shared/host-runtime/maintenance-lock.js';
import {
  canonicalOrdinaryProjectRoot,
  ordinarySingletonFile,
  parseHostMaintenanceOperationJson,
  sanitizedMaintenanceEnvironment,
} from '../src/shared/host-runtime/maintenance-command.js';
import { MAINTENANCE_CAPABILITY_ENV } from '../src/shared/host-runtime/process-identity.js';

function valueAfter(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`Missing ${flag}`);
  return value;
}

const argv = process.argv.slice(2);
if (argv.length !== 4 || argv[0] !== '--project-root' || argv[2] !== '--operation-json') {
  throw new Error('Maintenance launcher accepts only --project-root and --operation-json');
}
const projectRoot = canonicalOrdinaryProjectRoot(valueAfter(argv, '--project-root'));
const operation = parseHostMaintenanceOperationJson(valueAfter(argv, '--operation-json'));
if (operation.kind === 'rollback') {
  throw new Error('Rollback must use the dedicated fixed Stage 4e launcher');
}
const codeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const launcher = ordinarySingletonFile(
  path.join(projectRoot, 'scripts', 'launch-host-maintenance-command.ts'),
  'Host maintenance launcher',
);
if (launcher !== fileURLToPath(import.meta.url) || codeRoot !== projectRoot) {
  throw new Error('Host maintenance launcher must run from its own canonical project root');
}
const lifecycleScripts = {
  'add-whatsapp': 'add-whatsapp.sh',
  'install-whatsapp': 'install-whatsapp.sh',
} as const;
const command = operation.kind === 'lifecycle-script' ? '/bin/bash' : process.execPath;
const commandArgs =
  operation.kind === 'lifecycle-script'
    ? [
        ordinarySingletonFile(
          path.join(projectRoot, 'setup', lifecycleScripts[operation.operation]),
          `Lifecycle maintenance worker ${operation.operation}`,
        ),
      ]
    : [
        '--import',
        'tsx',
        ordinarySingletonFile(
          path.join(projectRoot, 'scripts', 'run-host-maintenance-command.ts'),
          'Host maintenance worker',
        ),
        '--project-root',
        projectRoot,
        '--operation-json',
        JSON.stringify(operation),
      ];
const capability = createHostMaintenanceCapability();
const workerEnv: NodeJS.ProcessEnv = {
  ...sanitizedMaintenanceEnvironment(),
  [MAINTENANCE_CAPABILITY_ENV]: capability,
  ...(operation.kind === 'lifecycle-script' ? { NANOCLAW_PRIVATE_MAINTENANCE: '1' } : {}),
};
const worker = spawn(command, commandArgs, {
  cwd: projectRoot,
  detached: true,
  stdio: 'inherit',
  env: workerEnv,
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.once(signal, () => {
    worker.kill(signal);
  });
}

worker.once('error', (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
worker.once('exit', (code, signal) => {
  if (signal) {
    process.stderr.write(`Private maintenance worker exited from ${signal}\n`);
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});
