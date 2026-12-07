import { redactValue } from './contracts/shared/secret-redact.js';

const LEVELS = { debug: 20, info: 30, warn: 40, error: 50, fatal: 60 } as const;
type Level = keyof typeof LEVELS;

const COLORS: Record<Level, string> = {
  debug: '\x1b[34m',
  info: '\x1b[32m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
  fatal: '\x1b[41m\x1b[37m',
};
const KEY_COLOR = '\x1b[35m';
const MSG_COLOR = '\x1b[36m';
const RESET = '\x1b[39m';
const FULL_RESET = '\x1b[0m';

const threshold = LEVELS[(process.env.LOG_LEVEL as Level) || 'info'] ?? LEVELS.info;

function formatErr(err: unknown): string {
  if (err instanceof Error) {
    return `{ type: "${err.constructor.name}", message: "${redactValue(err.message)}", stack: ${redactValue(err.stack ?? '')} }`;
  }
  return JSON.stringify(redactValue(err));
}

function formatData(data: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    parts.push(`${KEY_COLOR}${k}${RESET}=${k === 'err' ? formatErr(v) : JSON.stringify(redactValue(v))}`);
  }
  return parts.length ? ' ' + parts.join(' ') : '';
}

function ts(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function emit(level: Level, msg: string, data?: Record<string, unknown>): void {
  if (LEVELS[level] < threshold) return;
  const tag = `${COLORS[level]}${level.toUpperCase()}${level === 'fatal' ? FULL_RESET : RESET}`;
  const stream = LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout;
  stream.write(`[${ts()}] ${tag} ${MSG_COLOR}${redactValue(msg)}${RESET}${data ? formatData(data) : ''}\n`);
}

export const log = {
  debug: (msg: string, data?: Record<string, unknown>) => emit('debug', msg, data),
  info: (msg: string, data?: Record<string, unknown>) => emit('info', msg, data),
  warn: (msg: string, data?: Record<string, unknown>) => emit('warn', msg, data),
  error: (msg: string, data?: Record<string, unknown>) => emit('error', msg, data),
  fatal: (msg: string, data?: Record<string, unknown>) => emit('fatal', msg, data),
};

function emitCriticalRuntimeEvent(originalKind: string, summary: string, err: unknown): void {
  void import('./db/runtime-events.js')
    .then(({ recordRuntimeEvent }) => {
      try {
        recordRuntimeEvent({
          severity: 'critical',
          summary,
          detail: {
            kind: 'observability.event-write-failed',
            originalKind,
            error:
              err instanceof Error
                ? `${redactValue(err.message)}\n${redactValue(err.stack ?? '')}`
                : redactValue(String(err)),
          },
        });
      } catch (emitErr) {
        console.error(`[fatal] failed to record ${originalKind} meta-event:`, redactValue(emitErr));
      }
    })
    .catch((importErr) => {
      console.error(`[fatal] failed to import runtime-events for ${originalKind} emit:`, redactValue(importErr));
    });
}

function handleUncaughtException(err: Error): void {
  log.fatal('Uncaught exception (contained, host kept alive)', { err });
  emitCriticalRuntimeEvent('uncaught-exception', 'uncaught exception (host kept alive)', err);
}

function handleUnhandledRejection(reason: unknown): void {
  log.error('Unhandled rejection', { err: reason });
  emitCriticalRuntimeEvent('unhandled-rejection', 'unhandled promise rejection', reason);
}

const PROCESS_ERROR_LOGGING_INSTALLED = Symbol.for('nanoclaw.process-error-logging-installed');

export function installProcessErrorLogging(): boolean {
  const processState = process as NodeJS.Process & { [key: symbol]: boolean | undefined };
  if (processState[PROCESS_ERROR_LOGGING_INSTALLED]) return false;
  processState[PROCESS_ERROR_LOGGING_INSTALLED] = true;
  process.on('uncaughtException', handleUncaughtException);
  process.on('unhandledRejection', handleUnhandledRejection);
  return true;
}
