import { describe, expect, it } from 'vitest';

import { taskPrompt, taskScheduleText } from './taskSchedule';

describe('taskScheduleText', () => {
  it('words the common cron shapes and keeps any other expression as written', () => {
    expect(taskScheduleText('0 */2 * * *')).toEqual({ key: 'sessions.reader.task.everyHours', params: { n: 2 } });
    expect(taskScheduleText('15 * * * *')).toEqual({ key: 'sessions.reader.task.everyHours', params: { n: 1 } });
    expect(taskScheduleText('*/10 * * * *')).toEqual({ key: 'sessions.reader.task.everyMinutes', params: { n: 10 } });
    expect(taskScheduleText('5 8 * * *')).toEqual({ key: 'sessions.reader.task.daily', params: { time: '08:05' } });
    expect(taskScheduleText('0 9 * * 1')).toEqual({ key: 'sessions.reader.task.cron', params: { cron: '0 9 * * 1' } });
    expect(taskScheduleText(null)).toBeNull();
  });
});

describe('taskPrompt', () => {
  it('reads the prompt of a task payload and keeps other content as stored', () => {
    expect(taskPrompt(JSON.stringify({ prompt: 'Check the queue.', script: null }))).toBe('Check the queue.');
    expect(taskPrompt('plain text')).toBe('plain text');
  });
});
