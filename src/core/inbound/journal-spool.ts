import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { InboundEvent } from '../../shared/channels/adapter.js';
import { DATA_DIR } from '../../shared/config.js';
import { idemKey, recordObserved } from '../../shared/db/inbound-journal.js';
import { log } from '../../shared/log.js';

function spoolDir(): string {
  return process.env.NANOCLAW_JOURNAL_SPOOL_PATH || path.join(DATA_DIR, 'inbound-journal-spool');
}

function spoolFilePath(key: string): string {
  return path.join(spoolDir(), `${createHash('sha256').update(key).digest('hex')}.json`);
}

export function spoolObservation(event: InboundEvent): boolean {
  try {
    fs.mkdirSync(spoolDir(), { recursive: true });
    const target = spoolFilePath(idemKey(event));
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(event));
    fs.renameSync(tmp, target);
    return true;
  } catch (err) {
    log.error('Inbound journal spool write failed', { err });
    return false;
  }
}

export function removeSpooledObservation(event: InboundEvent): void {
  try {
    fs.rmSync(spoolFilePath(idemKey(event)), { force: true });
  } catch (err) {
    log.warn('Failed to remove spooled inbound observation', { err });
  }
}

export function harvestSpool(): { recovered: number; corrupt: number; failed: number } {
  const result = { recovered: 0, corrupt: 0, failed: 0 };
  let entries: string[];
  try {
    entries = fs.readdirSync(spoolDir()).filter((name) => name.endsWith('.json'));
  } catch {
    return result;
  }
  for (const name of entries) {
    const file = path.join(spoolDir(), name);
    let event: InboundEvent;
    try {
      event = JSON.parse(fs.readFileSync(file, 'utf8')) as InboundEvent;
    } catch (err) {
      try {
        fs.renameSync(file, `${file}.bad`);
      } catch {}
      log.error('Corrupt inbound spool file quarantined', { file: name, err });
      result.corrupt += 1;
      continue;
    }
    try {
      recordObserved(event);
      fs.rmSync(file, { force: true });
      result.recovered += 1;
    } catch (err) {
      log.warn('Inbound spool harvest could not re-journal event', { file: name, err });
      result.failed += 1;
    }
  }
  return result;
}
