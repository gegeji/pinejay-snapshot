import { message, type MessageRef } from '../../../../src/shared/i18n/messages';

export function taskScheduleText(recurrence: string | null | undefined): MessageRef | null {
  const cron = recurrence?.trim();
  if (!cron) return null;
  const fields = cron.split(/\s+/);
  if (fields.length !== 5) return message('sessions.reader.task.cron', { cron });
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  const everyDay = dayOfMonth === '*' && month === '*' && dayOfWeek === '*';
  if (everyDay) {
    const minuteStep = /^\*\/(\d+)$/.exec(minute);
    if (minuteStep && hour === '*') return message('sessions.reader.task.everyMinutes', { n: Number(minuteStep[1]) });
    if (/^\d+$/.test(minute)) {
      if (hour === '*') return message('sessions.reader.task.everyHours', { n: 1 });
      const hourStep = /^\*\/(\d+)$/.exec(hour);
      if (hourStep) return message('sessions.reader.task.everyHours', { n: Number(hourStep[1]) });
      if (/^\d+$/.test(hour)) {
        const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
        return message('sessions.reader.task.daily', { time });
      }
    }
  }
  return message('sessions.reader.task.cron', { cron });
}

export function taskPrompt(content: string): string {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      if (typeof record.prompt === 'string') return record.prompt;
      if (typeof record.text === 'string') return record.text;
    }
  } catch {}
  return content;
}
