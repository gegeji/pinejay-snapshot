import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const read = (relativePath: string): string => fs.readFileSync(path.join(root, relativePath), 'utf8');

describe('channel installer lifecycle contract', () => {
  for (const script of ['setup/add-telegram.sh', 'setup/add-discord.sh', 'setup/add-teams.sh']) {
    it(`${script} routes validation into the shared protected transaction`, () => {
      const source = read(script);
      expect(source).toContain('source "$PROJECT_ROOT/setup/lib/channel-install-entry.sh"');
      expect(source).toMatch(/nanoclaw_run_channel_install (?:telegram|discord|teams) add "\$@"/);
      expect(source).not.toMatch(/git fetch|git show|pnpm install|pnpm run build|bash start\.sh/);
      expect(source).not.toMatch(/\b(?:launchctl|systemctl)\b/);
    });
  }

  it('the shared entry stops before one closed maintenance operation and starts only after verification', () => {
    const source = read('setup/lib/channel-install-entry.sh');
    const stop = source.indexOf('bash "$PROJECT_ROOT/stop.sh"');
    const worker = source.indexOf('--maintenance-operation', stop);
    const postflight = source.indexOf('--preflight', worker);
    const start = source.indexOf('bash start.sh >&2');

    expect(stop).toBeGreaterThanOrEqual(0);
    expect(worker).toBeGreaterThan(stop);
    expect(postflight).toBeGreaterThan(worker);
    expect(start).toBeGreaterThan(postflight);
    expect(source).toContain('nanoclaw_channel_status failed "verified Host stop failed"');
    expect(source).toContain(
      'nanoclaw_channel_status failed "bash start.sh failed after committed channel transaction"',
    );
    expect(source).not.toMatch(/\b(?:launchctl|systemctl)\b/);

    const workerSource = read('scripts/install-channel.ts');
    expect(workerSource).toContain(
      "runHostMaintenanceOperation(projectRoot, { kind: 'channel-install', channel, persistEnv })",
    );
  });

  it('the WhatsApp setup flow delegates auth and .env mutation to the protected channel-state helper', () => {
    const driver = read('setup/channels/whatsapp.ts');
    const helper = read('scripts/channel-state-maintenance.ts');

    expect(driver).toContain("'scripts/channel-state-maintenance.ts'");
    expect(driver).toContain("'whatsapp-auth'");
    expect(driver).toContain("'whatsapp-own-number'");
    expect(driver).toContain('spawnStatusCommand(');
    expect(driver).not.toContain('writeAssistantHasOwnNumber');
    expect(driver).not.toMatch(/writeFileSync\([^\n]*\.env/);
    expect(driver).not.toContain("'start.sh'");
    expect(driver).not.toMatch(/\b(?:launchctl|systemctl|safeRestartLaunchd)\b/);

    const stop = helper.indexOf("path.join(args.projectRoot, 'stop.sh')");
    const worker = helper.indexOf('runHostMaintenanceOperation(args.projectRoot');
    const start = helper.indexOf("path.join(args.projectRoot, 'start.sh')");
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(worker).toBeGreaterThan(stop);
    expect(start).toBeGreaterThan(worker);
    expect(helper).toContain("['exec', 'tsx', 'setup/whatsapp-auth.ts'");
    expect(helper).not.toContain("'setup/index.ts', '--step', 'whatsapp-auth'");
  });

  it('setup recovery hints do not bypass the canonical scripts', () => {
    const source = read('setup/auto.ts');

    expect(source).toContain('bash stop.sh && bash start.sh');
    expect(source).not.toMatch(/\b(?:launchctl|systemctl)\b/);
  });
});
