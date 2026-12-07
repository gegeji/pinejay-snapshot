import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../shared/config.js';
import {
  type ClaimedRow,
  claimForReplay,
  countNonTerminalRows,
  markCommitted,
  markDead,
  pruneInboundJournal,
  reclaimOrphanedClaims,
} from '../../shared/db/inbound-journal.js';
import { pruneUnwiredInboundTextCopies } from '../../shared/db/inbound-text-copies.js';
import { harvestSpool } from './journal-spool.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import type { InboundEvent } from '../../shared/channels/adapter.js';
import { routeInbound } from '../router.js';
import { isNetworkAvailable } from '../../shared/util/backoff.js';
import { log } from '../../shared/log.js';
import { recordInboundDeadLetter, recordInboundRouteRecovered, type InboundRetry } from './inbound-retry.js';

const BOOT_ID = `${process.pid}-${new Date().toISOString()}`;

const BOOT_STARTED_AT = new Date().toISOString();

function replayLockPath(): string {
  return process.env.NANOCLAW_REPLAY_LOCK_PATH || path.join(DATA_DIR, 'runtime.lock');
}

function acquireReplayLock(): boolean {
  const lockPath = replayLockPath();
  try {
    const raw = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf8').trim() : '';
    const otherPid = raw ? Number(raw.split(' ')[0]) : NaN;
    if (Number.isFinite(otherPid) && otherPid !== process.pid && isPidAlive(otherPid)) {
      log.warn('Inbound replay skipped — another live runtime owns this data dir', {
        otherPid,
        lockPath,
      });
      return false;
    }
  } catch (err) {
    log.warn('Inbound replay lock read failed; proceeding', { err });
  }
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, `${process.pid} ${BOOT_ID}`);
  } catch (err) {
    log.warn('Inbound replay lock write failed; proceeding without lock', { err });
  }
  return true;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function replayInboundJournal(retry: InboundRetry): Promise<void> {
  if (process.env.NANOCLAW_NO_REPLAY === '1') {
    log.info('Inbound replay disabled via NANOCLAW_NO_REPLAY');
    replayDeferredEvent('disabled');
    return;
  }
  if (!(await isNetworkAvailable())) {
    log.info('Inbound replay deferred — host network offline');
    replayDeferredEvent('network-offline');
    return;
  }
  if (!acquireReplayLock()) {
    replayDeferredEvent('runtime-lock-held');
    return;
  }

  const spool = harvestSpool();
  if (spool.recovered + spool.corrupt + spool.failed > 0) {
    log.info('Harvested inbound journal spool', spool);
  }

  const reclaimed = reclaimOrphanedClaims();
  if (reclaimed > 0) log.info('Reclaimed orphaned inbound replay claims', { count: reclaimed });

  const pruned = pruneInboundJournal(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
  if (pruned > 0) log.info('Pruned old inbound journal rows', { count: pruned });
  const unwiredCopies = pruneUnwiredInboundTextCopies(new Date(Date.now() - 60 * 60 * 1000).toISOString());
  if (unwiredCopies > 0) log.info('Pruned text copies of unwired chats', { count: unwiredCopies });

  const rows = claimForReplay(BOOT_ID, BOOT_STARTED_AT);
  if (rows.length === 0) return;
  log.info('Replaying inbound journal', { count: rows.length });

  let recovered = 0;
  for (const row of rows) {
    if (await replayOne(row, retry)) recovered += 1;
  }
  log.info('Inbound journal replay complete', { recovered, total: rows.length });
}

async function replayOne(row: ClaimedRow, retry: InboundRetry): Promise<boolean> {
  let event: InboundEvent;
  try {
    event = JSON.parse(row.payload) as InboundEvent;
  } catch (err) {
    markDead(row.idem_key, BOOT_ID, 'replaying', err);
    recordInboundDeadLetter(row.idem_key, row.attempts, err);
    return false;
  }
  try {
    if (event.message.replayDisposition === 'discard') {
      markCommitted(row.idem_key, BOOT_ID, 'replaying');
      log.info('Discarded security-sensitive adapter control receipt during replay', { idemKey: row.idem_key });
      return true;
    }
    await routeInbound(event);
    if (markCommitted(row.idem_key, BOOT_ID, 'replaying') && row.attempts > 0) {
      recordInboundRouteRecovered(event, row.idem_key, row.attempts);
    }
    return true;
  } catch (err) {
    retry.routeFailed({ event, key: row.idem_key, owner: BOOT_ID, from: 'replaying', err });
    return false;
  }
}

function replayDeferredEvent(reason: 'runtime-lock-held' | 'network-offline' | 'disabled'): void {
  let pendingRows: number;
  try {
    pendingRows = countNonTerminalRows();
  } catch (err) {
    log.warn('Could not count stranded inbound journal rows', { err });
    return;
  }
  if (pendingRows === 0) return;
  recordRuntimeEvent({
    severity: 'warn',
    summary: 'Inbound replay deferred with stranded journal rows',
    detail: { kind: 'inbound.replay-deferred', reason, bootId: BOOT_ID, pendingRows },
  });
}
