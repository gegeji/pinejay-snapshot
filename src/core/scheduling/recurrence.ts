import type Database from 'better-sqlite3';
import { CronExpressionParser } from 'cron-parser';

import { TIMEZONE } from '../../shared/config.js';
import { log } from '../../shared/log.js';
import type { Session } from '../../shared/types.js';
import { recurringOccurrenceId } from '../../shared/contracts/shared/effects.js';
import { clearRecurrence, getCompletedRecurring, insertRecurrence } from './db.js';

export function handleRecurrence(inDb: Database.Database, session: Session, timeZone: string): void {
  const recurring = getCompletedRecurring(inDb);

  for (const msg of recurring) {
    try {
      const interval = CronExpressionParser.parse(msg.recurrence, { tz: timeZone });
      const nextRun = interval.next().toISOString();
      if (!nextRun) throw new Error(`recurrence ${msg.recurrence} has no next run`);
      const nextId = recurringOccurrenceId(msg.series_id, nextRun);
      const inserted = inDb.transaction(() => {
        const written = insertRecurrence(inDb, msg, nextId, nextRun);
        clearRecurrence(inDb, msg.id);
        return written;
      })();

      log.info(inserted ? 'Inserted next recurrence' : 'Next recurrence already armed', {
        originalId: msg.id,
        newId: nextId,
        seriesId: msg.series_id,
        nextRun,
        sessionId: session.id,
      });
    } catch (err) {
      log.error('Failed to compute next recurrence', {
        messageId: msg.id,
        sessionId: session.id,
        recurrence: msg.recurrence,
        err,
      });
    }
  }
}

export function rearmRecurringTasks(inDb: Database.Database, session: Session): void {
  try {
    handleRecurrence(inDb, session, TIMEZONE);
  } catch (err) {
    log.warn('Recurring-task re-arming failed; the session sweep continues', { sessionId: session.id, err });
  }
}
