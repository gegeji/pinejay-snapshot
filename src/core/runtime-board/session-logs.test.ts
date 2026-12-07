import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readSessionLogs } from './session-logs.js';

const SESS = 'sess-1777559121589-vjcfks';

describe('readSessionLogs', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('returns only lines containing the session id, merged across both log files in time order', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-logs-'));
    writeFileSync(
      join(dir, 'nanoclaw.log'),
      [
        `[10:00:01.000] INFO booted`,
        `[10:00:02.000] INFO delivered sessionId="${SESS}" count=1`,
        `[10:00:05.000] INFO pruned sessionId="sess-other" count=2`,
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'nanoclaw.error.log'),
      [`[10:00:03.000] ERROR container spawn failed sessionId="${SESS}"`].join('\n'),
    );

    const res = readSessionLogs(SESS, { limit: 10, logDir: dir });
    expect(res.lines).toHaveLength(2);
    expect(res.lines[0]).toContain('delivered');
    expect(res.lines[1]).toContain('spawn failed');
    expect(res.readErrors).toEqual([]);
  });

  it('keeps lines that cross midnight in their real order, within a file and across both files', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-logs-'));
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const main = join(dir, 'nanoclaw.log');
    const errors = join(dir, 'nanoclaw.error.log');
    writeFileSync(
      main,
      [
        `[23:59:58.000] INFO before-midnight sessionId="${SESS}"`,
        `[23:59:59.500] INFO unrelated sessionId="sess-other"`,
        `[00:00:01.000] INFO after-midnight sessionId="${SESS}"`,
        `    continuation of after-midnight sessionId="${SESS}"`,
        `[00:00:04.000] INFO latest sessionId="${SESS}"`,
      ].join('\n'),
    );
    writeFileSync(
      errors,
      [
        `[23:59:59.000] ERROR late-yesterday sessionId="${SESS}"`,
        `[00:00:02.000] ERROR early-today sessionId="${SESS}"`,
      ].join('\n'),
    );
    utimesSync(main, today, today);
    utimesSync(errors, today, today);

    const res = readSessionLogs(SESS, { limit: 10, logDir: dir });
    expect(
      res.lines.map(
        (line) => /(before-midnight|late-yesterday|continuation|after-midnight|early-today|latest)/.exec(line)?.[1],
      ),
    ).toEqual(['before-midnight', 'late-yesterday', 'after-midnight', 'continuation', 'early-today', 'latest']);
  });

  it('keeps the order of lines within a file even when a quiet gap of 12 to 24 hours hides the date change', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-logs-'));
    const main = join(dir, 'nanoclaw.log');
    const errors = join(dir, 'nanoclaw.error.log');
    writeFileSync(
      main,
      [
        `[20:00:00.000] INFO evening sessionId="${SESS}"`,
        `[09:00:00.000] INFO next-morning sessionId="${SESS}"`,
        `[09:30:00.000] INFO later-morning sessionId="${SESS}"`,
      ].join('\n'),
    );
    writeFileSync(errors, [`[09:15:00.000] ERROR between-mornings sessionId="${SESS}"`].join('\n'));
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    utimesSync(main, today, today);
    utimesSync(errors, today, today);

    const res = readSessionLogs(SESS, { limit: 10, logDir: dir });
    expect(res.lines.map((line) => /INFO (\S+)|ERROR (\S+)/.exec(line)?.slice(1).find(Boolean))).toEqual([
      'evening',
      'next-morning',
      'between-mornings',
      'later-morning',
    ]);
  });

  it('treats a line written slightly out of order as the same day and keeps it in file order', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-logs-'));
    const main = join(dir, 'nanoclaw.log');
    const errors = join(dir, 'nanoclaw.error.log');
    writeFileSync(
      main,
      [
        `[10:00:00.500] INFO first sessionId="${SESS}"`,
        `[10:00:00.400] INFO second sessionId="${SESS}"`,
        `[10:00:02.000] INFO third sessionId="${SESS}"`,
      ].join('\n'),
    );
    writeFileSync(errors, [`[10:00:01.000] ERROR between sessionId="${SESS}"`].join('\n'));
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    utimesSync(main, today, today);
    utimesSync(errors, today, today);

    const res = readSessionLogs(SESS, { limit: 10, logDir: dir });
    expect(res.lines.map((line) => /INFO (\S+)|ERROR (\S+)/.exec(line)?.slice(1).find(Boolean))).toEqual([
      'first',
      'second',
      'between',
      'third',
    ]);
  });

  it('reads the hour repeated when the clocks go back as the same day, not as a date change', () => {
    const tz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      dir = mkdtempSync(join(tmpdir(), 'nanoclaw-logs-'));
      const main = join(dir, 'nanoclaw.log');
      const errors = join(dir, 'nanoclaw.error.log');
      writeFileSync(
        main,
        [
          `[00:40:00.000] INFO a sessionId="${SESS}"`,
          `[01:59:00.000] INFO b sessionId="${SESS}"`,
          `[01:01:00.000] INFO c sessionId="${SESS}"`,
          `[02:00:00.000] INFO d sessionId="${SESS}"`,
        ].join('\n'),
      );
      writeFileSync(
        errors,
        [`[00:50:00.000] ERROR e sessionId="${SESS}"`, `[02:01:00.000] ERROR f sessionId="${SESS}"`].join('\n'),
      );
      const fallBackDay = new Date(2026, 10, 1, 12, 0, 0);
      utimesSync(main, fallBackDay, fallBackDay);
      utimesSync(errors, fallBackDay, fallBackDay);

      const res = readSessionLogs(SESS, { limit: 10, logDir: dir });
      expect(res.lines.map((line) => /(?:INFO|ERROR) (\S+)/.exec(line)?.[1])).toEqual(['a', 'e', 'b', 'c', 'd', 'f']);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it('keeps only the most recent `limit` lines', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-logs-'));
    const lines = Array.from({ length: 9 }, (_, i) => `[10:00:0${i}.000] INFO step${i} sessionId="${SESS}"`);
    writeFileSync(join(dir, 'nanoclaw.log'), lines.join('\n'));
    const res = readSessionLogs(SESS, { limit: 3, logDir: dir });
    expect(res.lines).toHaveLength(3);
    expect(res.lines[2]).toContain('step8');
    expect(res.lines[0]).toContain('step6');
  });

  it('tolerates missing log files, reporting them in readErrors only when unexpected', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-logs-'));
    const res = readSessionLogs(SESS, { limit: 10, logDir: dir });
    expect(res.lines).toEqual([]);
    expect(res.readErrors).toEqual([]);
  });

  describe('window around an instant', () => {
    const at = (h: number, m: number, s: number) => new Date(2026, 9, 1, h, m, s).getTime();
    const line = (time: string, text: string) => `[${time}] INFO ${text} sessionId="${SESS}"`;

    it('keeps lines within the window of the Host local time of day and drops the rest', () => {
      dir = mkdtempSync(join(tmpdir(), 'nanoclaw-logs-'));
      writeFileSync(
        join(dir, 'nanoclaw.log'),
        [
          line('20:51:36.999', 'too-early'),
          line('20:51:37.000', 'window-start'),
          line('20:52:07.020', 'middle'),
          line('20:52:37.000', 'window-end'),
          line('20:52:37.001', 'too-late'),
          `unprefixed line for ${SESS}`,
        ].join('\n'),
      );
      const res = readSessionLogs(SESS, { limit: 10, logDir: dir, around: at(20, 52, 7), windowMs: 30_000 });
      expect(res.lines.map((entry) => /INFO (\S+)/.exec(entry)![1])).toEqual(['window-start', 'middle', 'window-end']);
    });

    it('wraps at midnight and keeps a window that spans it in order', () => {
      dir = mkdtempSync(join(tmpdir(), 'nanoclaw-logs-'));
      writeFileSync(
        join(dir, 'nanoclaw.log'),
        [
          line('00:00:10.000', 'after-midnight'),
          line('23:59:45.000', 'before-midnight'),
          line('12:00:00.000', 'noon'),
          line('00:00:40.000', 'out-of-window'),
        ].join('\n'),
      );
      const early = readSessionLogs(SESS, { limit: 10, logDir: dir, around: at(0, 0, 5), windowMs: 30_000 });
      expect(early.lines.map((entry) => /INFO (\S+)/.exec(entry)![1])).toEqual(['before-midnight', 'after-midnight']);
      const late = readSessionLogs(SESS, { limit: 10, logDir: dir, around: at(23, 59, 55), windowMs: 30_000 });
      expect(late.lines.map((entry) => /INFO (\S+)/.exec(entry)![1])).toEqual(['before-midnight', 'after-midnight']);
    });

    it('merges both files by offset and returns nothing when no line is in the window', () => {
      dir = mkdtempSync(join(tmpdir(), 'nanoclaw-logs-'));
      writeFileSync(join(dir, 'nanoclaw.log'), line('10:00:05.000', 'info-line'));
      writeFileSync(join(dir, 'nanoclaw.error.log'), `[10:00:02.000] ERROR error-line sessionId="${SESS}"`);
      const both = readSessionLogs(SESS, { limit: 10, logDir: dir, around: at(10, 0, 3), windowMs: 30_000 });
      expect(both.lines).toHaveLength(2);
      expect(both.lines[0]).toContain('error-line');
      const none = readSessionLogs(SESS, { limit: 10, logDir: dir, around: at(15, 0, 0), windowMs: 30_000 });
      expect(none.lines).toEqual([]);
    });
  });
});
