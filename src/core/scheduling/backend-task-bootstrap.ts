import { CronExpressionParser } from 'cron-parser';

export function nextCronRun(recurrence: string, moduleLabel: string, timeZone: string): string {
  const iso = CronExpressionParser.parse(recurrence, { tz: timeZone }).next().toISOString();
  if (!iso) throw new Error(`Unable to compute next run for ${moduleLabel} recurrence: ${recurrence}`);
  return iso;
}
