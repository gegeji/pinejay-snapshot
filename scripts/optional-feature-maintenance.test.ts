import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  performProtectedOptionalFeatureOperation,
  runOptionalFeatureMaintenance,
  type OptionalFeatureCommandExecutor,
} from './optional-feature-maintenance.js';

const roots: string[] = [];

function recordedCommand(command: string, args: string[]): { rendered: string; logicalArgs: string[] } {
  if (command === process.execPath && args[0] && /^pnpm(?:\.c?js)?$/.test(path.basename(args[0]))) {
    return { rendered: `pnpm ${args.slice(1).join(' ')}`, logicalArgs: args.slice(1) };
  }
  return { rendered: `${command} ${args.join(' ')}`, logicalArgs: args };
}

function makeRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-optional-feature-')));
  roots.push(root);
  for (const directory of [
    'data',
    'src/core/channels',
    '.agents/skills/add-dashboard/resources',
    '.claude/skills/add-dashboard/resources',
  ]) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'src/core/channels/index.ts'), "import './web.js';\n");
  fs.writeFileSync(
    path.join(root, 'src/index.ts'),
    'async function main() {\n  await startRuntimeBoardListener();\n}\n',
  );
  fs.writeFileSync(path.join(root, '.env'), 'KEEP=value\n', { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'package.json'), '{"dependencies":{}}\n');
  fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  const resource =
    "import { getDestinations } from './db/agent-destinations.js';\nexport function startDashboardPusher() {}\nexport function stopDashboardPusher() {}\n";
  fs.writeFileSync(path.join(root, '.agents/skills/add-dashboard/resources/dashboard-pusher.ts'), resource);
  fs.writeFileSync(path.join(root, '.claude/skills/add-dashboard/resources/dashboard-pusher.ts'), resource);
  return root;
}

function executor(calls: string[], failFirstBuild = false): OptionalFeatureCommandExecutor {
  let shouldFail = failFirstBuild;
  return {
    run(command, args) {
      const recorded = recordedCommand(command, args);
      calls.push(recorded.rendered);
      if (recorded.logicalArgs.join(' ') === 'run build' && shouldFail) {
        shouldFail = false;
        throw new Error('synthetic build failure');
      }
    },
    output(command, args) {
      calls.push(recordedCommand(command, args).rendered);
      return `// ${args.at(-1)}\n`;
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('protected optional feature maintenance', () => {
  it('keeps Emacs fetch, copies, source registration, environment and build in one worker operation', () => {
    const root = makeRoot();
    const calls: string[] = [];
    performProtectedOptionalFeatureOperation(
      root,
      'install-emacs',
      executor(calls),
      {
        emacsPort: '8767',
        emacsPlatformId: 'editor',
        now: new Date('2026-08-08T01:02:03.000Z'),
      },
      () => {},
    );

    expect(calls).toEqual([
      'git fetch origin channels',
      'git show origin/channels:src/core/channels/emacs.ts',
      'git show origin/channels:src/core/channels/emacs.test.ts',
      'git show origin/channels:emacs/nanoclaw.el',
      'pnpm run build',
    ]);
    expect(fs.readFileSync(path.join(root, 'src/core/channels/index.ts'), 'utf8')).toContain("import './emacs.js';");
    const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
    expect(env).toContain('EMACS_ENABLED=true');
    expect(env).toContain('EMACS_CHANNEL_PORT=8767');
    expect(env).toContain('EMACS_PLATFORM_ID=editor');
    expect(env).toMatch(/EMACS_AUTH_TOKEN=[0-9a-f]{48}/);
  });

  it('restores Emacs source and environment before reporting a build failure', () => {
    const root = makeRoot();
    const originalIndex = fs.readFileSync(path.join(root, 'src/core/channels/index.ts'));
    const originalEnv = fs.readFileSync(path.join(root, '.env'));
    const calls: string[] = [];

    expect(() =>
      performProtectedOptionalFeatureOperation(root, 'install-emacs', executor(calls, true), {}, () => {}),
    ).toThrow(/failed and was rolled back/);
    expect(fs.existsSync(path.join(root, 'src/core/channels/emacs.ts'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'emacs/nanoclaw.el'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'src/core/channels/index.ts'))).toEqual(originalIndex);
    expect(fs.readFileSync(path.join(root, '.env'))).toEqual(originalEnv);
    expect(calls.at(-1)).toBe('pnpm run build');
  });

  it('routes dashboard package, source, environment and build through the protected operation', () => {
    const root = makeRoot();
    const calls: string[] = [];
    performProtectedOptionalFeatureOperation(
      root,
      'install-dashboard',
      executor(calls),
      {
        dashboardPort: '3111',
      },
      () => {},
    );

    expect(calls).toEqual([
      'pnpm install --lockfile-only --ignore-scripts',
      'pnpm install --frozen-lockfile',
      'pnpm run build',
    ]);
    expect(fs.readFileSync(path.join(root, 'src/dashboard-pusher.ts'), 'utf8')).toContain(
      "'./modules/agent-to-agent/db/agent-destinations.js'",
    );
    expect(fs.readFileSync(path.join(root, 'src/index.ts'), 'utf8')).toContain('BEGIN NANOCLAW OPTIONAL DASHBOARD');
    const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
    expect(env).toContain('DASHBOARD_PORT=3111');
    expect(env).toMatch(/DASHBOARD_SECRET=nc-[0-9a-f]{48}/);
  });

  it('rejects invalid user arguments before attempting stop', () => {
    const root = makeRoot();
    expect(() =>
      runOptionalFeatureMaintenance(['--project-root', root, '--operation', 'install-emacs', '--emacs-port', '70000']),
    ).toThrow(/outside 1\.\.65535/);
    expect(() =>
      runOptionalFeatureMaintenance([
        '--project-root',
        root,
        '--operation',
        'install-emacs',
        '--emacs-platform-id',
        'contains space',
      ]),
    ).toThrow(/unsupported characters/);
    expect(() =>
      runOptionalFeatureMaintenance([
        '--project-root',
        root,
        '--operation',
        'remove-dashboard',
        '--dashboard-port',
        '3111',
      ]),
    ).toThrow(/only for install-dashboard/);
    expect(() =>
      runOptionalFeatureMaintenance([
        '--project-root',
        root,
        '--operation',
        'install-dashboard',
        '--dashbord-port',
        '3111',
      ]),
    ).toThrow(/Unsupported optional-feature argument/);
    expect(fs.existsSync(path.join(root, 'stop.sh'))).toBe(false);
  });
});
