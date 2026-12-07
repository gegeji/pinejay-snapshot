import { productFailure, type ProductFailure } from '../../shared/i18n/product-errors.js';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';

import type * as Wire from '../../shared/contracts/shared/session-detail-wire.js';

const LOG_FILES = ['nanoclaw.log', 'nanoclaw.error.log'];
const FILE_TAIL_WINDOW_BYTES = 2 * 1024 * 1024;
const TIME_PREFIX_RE = /^\[(\d{2}):(\d{2}):(\d{2})\.(\d{3})\]/;
const DAY_MS = 24 * 60 * 60 * 1000;
const WRITE_JITTER_MS = 5 * 60 * 1000;

export type SessionLogsResult = Wire.SessionLogsResult<ProductFailure>;

function readTail(filePath: string): { text: string; modifiedAtMs: number } | null {
  let size: number;
  let modifiedAtMs: number;
  try {
    ({ size, mtimeMs: modifiedAtMs } = statSync(filePath));
  } catch {
    return null;
  }
  const fd = openSync(filePath, 'r');
  try {
    const len = Math.min(size, FILE_TAIL_WINDOW_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const text = buf.toString('utf8');
    if (len === size) return { text, modifiedAtMs };
    const nl = text.indexOf('\n');
    return { text: nl === -1 ? text : text.slice(nl + 1), modifiedAtMs };
  } finally {
    closeSync(fd);
  }
}

export function localTimeOfDayMs(instant: number): number {
  const date = new Date(instant);
  return ((date.getHours() * 60 + date.getMinutes()) * 60 + date.getSeconds()) * 1000 + date.getMilliseconds();
}

function localDayNumber(instant: number): number {
  const date = new Date(instant);
  return Math.round(new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() / DAY_MS);
}

function clockSetBackMs(noon: Date): number {
  const offsetAt = (hour: number, minute: number) =>
    new Date(noon.getFullYear(), noon.getMonth(), noon.getDate(), hour, minute).getTimezoneOffset();
  return Math.max(0, offsetAt(23, 59) - offsetAt(0, 0)) * 60_000;
}

function lineInstantKeys(lines: readonly string[], modifiedAtMs: number): number[] {
  const keys = new Array<number>(lines.length);
  let day = localDayNumber(modifiedAtMs);
  const calendarDay = new Date(modifiedAtMs);
  calendarDay.setHours(12, 0, 0, 0);
  let later: number | null = null;
  let laterKey = Number.POSITIVE_INFINITY;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const at = prefixTimeOfDayMs(lines[index]!);
    if (at === null) {
      keys[index] = Number.NaN;
      continue;
    }
    if (later !== null && at > later + WRITE_JITTER_MS + clockSetBackMs(calendarDay)) {
      day -= 1;
      calendarDay.setDate(calendarDay.getDate() - 1);
    }
    later = at;
    laterKey = Math.min(day * DAY_MS + at, laterKey);
    keys[index] = laterKey;
  }
  let carried = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < lines.length; index += 1) {
    if (Number.isNaN(keys[index])) keys[index] = carried;
    else carried = keys[index]!;
  }
  return keys;
}

function prefixTimeOfDayMs(line: string): number | null {
  const match = TIME_PREFIX_RE.exec(line);
  if (!match) return null;
  return ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[4]);
}

function mergeKeepingFileOrder<T extends { instant: number }>(files: readonly T[][]): T[] {
  const heads = files.map(() => 0);
  const merged: T[] = [];
  for (;;) {
    let pick = -1;
    for (const [file, lines] of files.entries()) {
      const head = lines[heads[file]!];
      if (head === undefined) continue;
      if (pick === -1 || head.instant < files[pick]![heads[pick]!]!.instant) pick = file;
    }
    if (pick === -1) return merged;
    merged.push(files[pick]![heads[pick]!]!);
    heads[pick]! += 1;
  }
}

export function readSessionLogs(
  sessionId: string,
  opts: { limit: number; logDir?: string; around?: number; windowMs?: number },
): SessionLogsResult {
  const logDir = opts.logDir ?? path.resolve(process.cwd(), 'logs');
  const readErrors: SessionLogsResult['readErrors'] = [];
  const perFile: Array<Array<{ instant: number; order: number; seq: number; line: string }>> = [];
  const aroundMs = opts.around === undefined ? null : localTimeOfDayMs(opts.around);
  const windowMs = opts.windowMs ?? 0;
  let seq = 0;

  for (const name of LOG_FILES) {
    let content: { text: string; modifiedAtMs: number } | null;
    try {
      content = readTail(path.join(logDir, name));
    } catch (err) {
      readErrors.push({
        source: name,
        failure: productFailure('session_logs_read_failed', {}),
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (content === null) continue;
    const fileLines = content.text.split('\n');
    const instants = lineInstantKeys(fileLines, content.modifiedAtMs);
    const matched: (typeof perFile)[number] = [];
    perFile.push(matched);
    for (const [index, line] of fileLines.entries()) {
      if (!line.includes(sessionId)) continue;
      let order = 0;
      if (aroundMs !== null) {
        const at = prefixTimeOfDayMs(line);
        if (at === null) continue;
        const offset = (((at - aroundMs + DAY_MS / 2) % DAY_MS) + DAY_MS) % DAY_MS;
        const distance = offset - DAY_MS / 2;
        if (Math.abs(distance) > windowMs) continue;
        order = distance;
      }
      matched.push({ instant: instants[index]!, order, seq: seq++, line });
    }
  }

  const ordered =
    aroundMs !== null
      ? perFile.flat().sort((a, b) => a.order - b.order || a.seq - b.seq)
      : mergeKeepingFileOrder(perFile);
  const lines = ordered.slice(Math.max(0, ordered.length - opts.limit)).map((m) => m.line);
  return { lines, readErrors };
}
