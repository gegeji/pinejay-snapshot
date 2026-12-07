/**
 * Manage Runtime Board passkeys from a shell on the host.
 *
 * This is the recovery path that needs no browser session: after SSH-ing into
 * the server, the operator can list devices, remove a lost one, and issue a
 * one-time enrollment link for a new device. The link is opened on the public
 * origin, where the device registers with Touch ID or Face ID.
 *
 * Usage:
 *   pnpm exec tsx scripts/dashboard-passkey.ts list
 *   pnpm exec tsx scripts/dashboard-passkey.ts enroll
 *   pnpm exec tsx scripts/dashboard-passkey.ts remove <credential-id>
 */
import path from 'path';

import { DATA_DIR, RUNTIME_BOARD_PORT } from '../src/shared/config.js';
import { PasskeyService } from '../src/shared/dashboard-auth/passkey.js';
import { closeDb, initDb } from '../src/shared/db/connection.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import { resolveConfiguredPublicListener } from '../src/core/runtime-board/public-access.js';

const ACTOR = 'host-cli';

function main(): number {
  const [command, argument] = process.argv.slice(2);
  runMigrations(initDb(path.join(DATA_DIR, 'v2.db')));
  let config: ReturnType<typeof resolveConfiguredPublicListener>;
  try {
    config = resolveConfiguredPublicListener(RUNTIME_BOARD_PORT);
  } catch (error) {
    closeDb();
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (!config) {
    closeDb();
    console.error(
      'No public listener is configured. Enable it from the local panel (Access devices), or set NANOCLAW_DASHBOARD_PUBLIC_ORIGIN and NANOCLAW_DASHBOARD_PUBLIC_PORT, then restart the host.',
    );
    return 2;
  }

  try {
    const passkeys = new PasskeyService({ origin: config.origin });
    if (command === 'list') {
      const devices = passkeys.list();
      if (devices.length === 0) console.log('No passkeys registered.');
      for (const device of devices) {
        console.log(
          `${device.credentialId}  ${device.deviceLabel}  created ${device.createdAt}  last used ${device.lastUsedAt ?? 'never'}`,
        );
      }
      return 0;
    }
    if (command === 'enroll') {
      const link = passkeys.issueEnrollmentLink(ACTOR);
      console.log(link.url);
      console.log(`Valid until ${new Date(link.expiresAt * 1000).toISOString()}, single use.`);
      return 0;
    }
    if (command === 'remove' && argument) {
      if (!passkeys.remove(argument, ACTOR)) {
        console.error(`No passkey with credential id ${argument}.`);
        return 1;
      }
      console.log(`Removed ${argument}. Existing sessions stay valid until they expire (at most 12 hours).`);
      return 0;
    }
    console.error('Usage: dashboard-passkey.ts list | enroll | remove <credential-id>');
    return 2;
  } finally {
    closeDb();
  }
}

process.exitCode = main();
