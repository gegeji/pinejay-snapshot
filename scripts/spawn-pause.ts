/**
 * Operator entry point for the global spawn-pause circuit breaker.
 *
 * Trigger surface is deliberately a host-run script, not an agent-callable
 * MCP tool: the flag blocks every NEW-worker path (create_agent and — via the
 * marker files reconciled by host-sweep — the
 * container-side Task hook), so only a human operator with shell access to
 * the canonical runtime host should be able to flip it.
 *
 * This CLI only writes the DB flag. Marker files under each active session
 * dir are reconciled by the long-running host-sweep tick, so the flip
 * takes effect on containers within one sweep interval; the CLI does not need
 * the host process to be running to record the intent.
 *
 * Usage:
 *   pnpm exec tsx scripts/spawn-pause.ts status
 *   pnpm exec tsx scripts/spawn-pause.ts on [--reason="incident text"]
 *   pnpm exec tsx scripts/spawn-pause.ts off
 */
import os from 'node:os';

import { closeDb, getSpawnPauseState, isSpawnPaused, setSpawnPause } from '../src/shared/db/index.js';
import { openCentralDb } from './lib/central-db.js';

function usage(): never {
  throw new Error('Usage: pnpm exec tsx scripts/spawn-pause.ts <status|on|off> [--reason="..."] [--actor=<id>]');
}

const [, , commandRaw, ...rest] = process.argv;
if (!commandRaw || !['status', 'on', 'off'].includes(commandRaw)) usage();
const command = commandRaw as 'status' | 'on' | 'off';

const reasonArg = rest.find((arg) => arg.startsWith('--reason='));
const reason = reasonArg ? reasonArg.slice('--reason='.length) : null;
const actorArg = rest.find((arg) => arg.startsWith('--actor='));
const actorId = actorArg ? actorArg.slice('--actor='.length) : os.userInfo().username;

openCentralDb();

try {
  if (command === 'status') {
    const state = getSpawnPauseState();
    process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
  } else {
    const paused = command === 'on';
    setSpawnPause(paused, { actorKind: 'host', actorId, reason, now: new Date().toISOString() });
    process.stdout.write(`spawn pause is now ${isSpawnPaused() ? 'ON' : 'OFF'} (actor=${actorId})\n`);
  }
} finally {
  closeDb();
}
