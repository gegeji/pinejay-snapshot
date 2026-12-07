import { afterEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { initializeDeploymentCapabilities } from './deployment-capabilities.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function browserEnv(unavailable?: string): NodeJS.ProcessEnv {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'capability-test-'));
  directories.push(directory);
  fs.writeFileSync(path.join(directory, 'agent-browser'), '#!/bin/sh\necho real-browser\n', { mode: 0o755 });
  return { PATH: `${directory}:/usr/bin:/bin`, NANOCLAW_UNAVAILABLE_CAPABILITIES: unavailable };
}

test('disabled browser refuses shell invocation before the installed command runs', () => {
  const env = browserEnv(' local_whisper , browser , x_scrape ');
  const instructions = initializeDeploymentCapabilities(env);
  const initializedPath = env.PATH;
  expect(initializeDeploymentCapabilities(env)).toBe(instructions);
  expect(env.PATH).toBe(initializedPath);
  directories.push(env.PATH!.split(path.delimiter)[0]);
  const result = spawnSync('/bin/sh', ['-c', 'agent-browser open https://example.com'], { env, encoding: 'utf8' });
  expect(result.status).toBe(69);
  expect(result.stderr).toContain('Browser invocation is not provided by this deployment');
  expect(result.stdout).toBe('');
  expect(instructions).not.toContain('local_whisper');
  expect(instructions).toContain('X (Twitter) scraping');
  expect(instructions).toContain('Do not retry');
});

test.each([undefined, 'local_whisper', 'x_scrape', 'browser_other'])(
  'available browser preserves PATH for %s',
  (unavailable) => {
    const env = browserEnv(unavailable);
    const originalPath = env.PATH;
    const instructions = initializeDeploymentCapabilities(env);
    expect(env.PATH).toBe(originalPath);
    const result = spawnSync('/bin/sh', ['-c', 'agent-browser'], { env, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('real-browser');
    expect(instructions).not.toContain('Browser invocation');
    if (unavailable === undefined) expect(instructions).toBe('');
  },
);

test('mounted runner initializes the gate before provider creation and passes its guidance', () => {
  const entry = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  expect(entry.indexOf('const deploymentInstructions = initializeDeploymentCapabilities()')).toBeLessThan(
    entry.indexOf('const provider = createProvider('),
  );
  expect(entry).toContain('const instructions = [\n    deploymentInstructions,');
  expect(entry).toContain('env: { ...process.env }');
});
