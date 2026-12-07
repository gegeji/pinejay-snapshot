import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// The suite needs the Node major pinned in .nvmrc: on an older Node (for
// example a shell whose PATH puts another tool's bundled Node first) dozens of
// installer, maintenance and egress-proxy tests fail with errors that do not
// name the cause. Stop once with the cause instead.
const requiredNodeMajor = Number(
  fs
    .readFileSync(new URL('.nvmrc', import.meta.url), 'utf8')
    .trim()
    .split('.')[0],
);
const nodeMajor = Number(process.versions.node.split('.')[0]);
if (Number.isInteger(requiredNodeMajor) && nodeMajor < requiredNodeMajor) {
  throw new Error(
    `Tests need Node ${requiredNodeMajor} (.nvmrc) but are running on ${process.version} at ${process.execPath}. ` +
      'Put the matching Node first on PATH, for example with `nvm use`.',
  );
}

export default defineConfig({
  resolve: {
    // Container sources import the shared contracts as @shared/* (see
    // container/agent-runner/src/tsconfig.json); Host suites that load those
    // sources resolve the alias to the same directory.
    alias: [
      { find: /^@shared\//, replacement: fileURLToPath(new URL('./src/shared/contracts/shared/', import.meta.url)) },
    ],
  },
  test: {
    // Pin the zone: src/shared/config.ts falls back to the host zone, and several suites
    // assert local-date behaviour in the deployment zone (Asia/Hong_Kong).
    env: { TZ: 'Asia/Hong_Kong' },
    // Each test file gets a temporary HOME with a synthetic storage
    // declaration, so no suite resolves this machine's installation; it runs
    // first because modules resolve roots at load time. Rehearsal mode is then
    // pinned off so the suite does not depend on whether this Mac hosts one.
    setupFiles: [
      './tests/setup/isolated-storage.ts',
      './tests/setup/no-rehearsal.ts',
      './tests/setup/reset-source-breakers.ts',
    ],
    // ?raw imports of .css must return real content; the widget renderer inlines
    // its stylesheets into iframe srcdoc.
    css: true,
    // container/agent-runner tests run under Bun (they depend on bun:sqlite).
    // See container/agent-runner/package.json "test" script.
    include: [
      'src/**/*.test.ts',
      'setup/**/*.test.ts',
      'scripts/**/*.test.ts',
      'tests/e2e/feed-subsystem.test.ts',
      // Static checks over the source tree.
      'tests/lint/**/*.test.ts',
    ],
  },
});
