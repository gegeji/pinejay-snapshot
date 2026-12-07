import { DEFAULT_CAP_MS, nextDelayMs } from '../../shared/util/backoff.js';

const BASE_DELAYS_MS = [10_000, 30_000, 120_000, 300_000, 900_000, 1_800_000];
const MAX_ERROR_CHARS = 500;
const MAX_CAUSE_DEPTH = 4;
const MAX_AGGREGATE_BRANCHES = 2;
const DEFAULT_DELAYED_THRESHOLD_MS = 120_000;
const DEFAULT_DELAYED_PREFIX_TIMEZONE = 'Asia/Shanghai';
const DELIVERY_RETRY_CAP_MS = DEFAULT_CAP_MS;

export interface DelayedPrefixInput {
  rawContent: string;
  attempts: number;
  generatedAt: string;
  now?: Date;
  delayedThresholdMs?: number;
  userVisible: boolean;
}

export function computeRetryDelayMs(attempts: number, jitterRatio = Math.random() * 0.4 - 0.2): number {
  const clampedJitter = Math.max(-0.2, Math.min(0.2, jitterRatio));
  const idx = Math.max(attempts, 1) - 1;
  if (idx < BASE_DELAYS_MS.length) {
    return Math.round(BASE_DELAYS_MS[idx]! * (1 + clampedJitter));
  }
  const tail = attempts - BASE_DELAYS_MS.length;
  return nextDelayMs(tail + 1, {
    baseMs: BASE_DELAYS_MS[BASE_DELAYS_MS.length - 1]! * 2,
    capMs: DELIVERY_RETRY_CAP_MS,
  });
}

export function nextRetryIso(now: Date, attempts: number, jitterRatio?: number): string {
  const delay = jitterRatio === undefined ? computeRetryDelayMs(attempts) : computeRetryDelayMs(attempts, jitterRatio);
  return new Date(now.getTime() + delay).toISOString();
}

function errorAnnotations(err: object): string {
  const rec = err as Record<string, unknown>;
  const bits: string[] = [];
  if (typeof rec.code === 'string') bits.push(`code=${rec.code}`);
  if (typeof rec.errno === 'number') bits.push(`errno=${rec.errno}`);
  if (typeof rec.syscall === 'string') bits.push(`syscall=${rec.syscall}`);
  const host = typeof rec.hostname === 'string' ? rec.hostname : typeof rec.address === 'string' ? rec.address : '';
  if (host) bits.push(`host=${host}${typeof rec.port === 'number' ? `:${rec.port}` : ''}`);
  return bits.length > 0 ? ` [${bits.join(' ')}]` : '';
}

function describeErrorLink(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}${errorAnnotations(err)}`;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return `${String((err as { message: unknown }).message)}${errorAnnotations(err)}`;
  }
  return String(err);
}

export function summarizeDeliveryError(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof cur === 'object' && cur !== null) {
      if (seen.has(cur)) break;
      seen.add(cur);
    }
    parts.push(depth === 0 ? describeErrorLink(cur) : `caused by ${describeErrorLink(cur)}`);
    const branches = typeof cur === 'object' && cur !== null ? (cur as { errors?: unknown }).errors : undefined;
    if (Array.isArray(branches)) {
      for (const branch of branches.slice(0, MAX_AGGREGATE_BRANCHES)) {
        parts.push(`+ ${describeErrorLink(branch)}`);
      }
    }
    const next = typeof cur === 'object' && cur !== null ? (cur as { cause?: unknown }).cause : undefined;
    if (next === undefined || next === null) break;
    cur = next;
  }
  return parts.join('; ').slice(0, MAX_ERROR_CHARS);
}

export function applyDelayedDeliveryPrefix(input: DelayedPrefixInput): string {
  if (!input.userVisible) return input.rawContent;

  const now = input.now ?? new Date();
  const threshold = input.delayedThresholdMs ?? DEFAULT_DELAYED_THRESHOLD_MS;
  const generatedTime = parseGeneratedAtMs(input.generatedAt);
  if (!Number.isFinite(generatedTime) || now.getTime() - generatedTime < threshold) {
    return input.rawContent;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(input.rawContent);
  } catch {
    return input.rawContent;
  }

  if (!isTextJsonObject(parsed)) {
    return input.rawContent;
  }

  return JSON.stringify({
    ...parsed,
    text: `[延迟送达：这条回复生成于 ${formatGeneratedAtForPrefix(input.generatedAt)}，因频道投递失败现在补发]\n\n${parsed.text}`,
  });
}

function isTextJsonObject(value: unknown): value is { text: string; [key: string]: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { text?: unknown }).text === 'string'
  );
}

function parseGeneratedAtMs(generatedAt: string): number {
  const trimmed = generatedAt.trim();
  const sqliteDatetime = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d{1,3})?$/.exec(trimmed);

  // SQLite emits timezone-less "YYYY-MM-DD HH:MM:SS" values. Letting Node parse
  // those directly would use the host local timezone, so tests and delayed-prefix
  // decisions would change across machines. Treat DB-generated naive timestamps
  // as UTC to match the ISO timestamps used elsewhere in retry scheduling.
  if (sqliteDatetime) {
    const [, date, time, fractional = ''] = sqliteDatetime;
    return Date.parse(`${date}T${time}${fractional}Z`);
  }

  return Date.parse(trimmed);
}

function formatGeneratedAtForPrefix(generatedAt: string): string {
  const ms = parseGeneratedAtMs(generatedAt);
  if (!Number.isFinite(ms)) return generatedAt;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: process.env.TZ || DEFAULT_DELAYED_PREFIX_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  if (!byType.year || !byType.month || !byType.day || !byType.hour || !byType.minute) return generatedAt;
  return `${byType.year}-${byType.month}-${byType.day} ${byType.hour}:${byType.minute}`;
}
