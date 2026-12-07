import type Database from 'better-sqlite3';

import type { HostModelCapabilities } from '../../shared/contracts/host-capabilities.js';
import { recordRuntimeEvent, type RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import type { EmailFetchCompleted } from './fetch-listeners.js';
import { EMAIL_GATE_DEFAULT_MODEL, EMAIL_GATE_PROMPT_VERSION, judgeEmail } from './gate.js';
import {
  readGateInputs,
  readGateRecords,
  saveGateOutcome,
  selectEmailsToJudge,
  type EmailGateRecord,
} from './gate-store.js';

export const EMAIL_GATE_SETTING = 'NANOCLAW_EMAIL_GATE';
export const EMAIL_GATE_MODEL_SETTING = 'NANOCLAW_EMAIL_GATE_MODEL';
export const EMAIL_ENTRY_BODIES_SETTING = 'NANOCLAW_EMAIL_ENTRY_BODIES';

export const EMAIL_GATE_CONCURRENCY = 2;
export const EMAIL_GATE_MAX_ATTEMPTS = 3;
export const EMAIL_GATE_BACKFILL_DAYS = 30;
const BACKFILL_BATCH = 20;
const FETCH_BATCH = 500;

function switchOn(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off');
}

export interface EmailGateSettings {
  gateEnabled(): boolean;
  model(): string;
  bodiesEnabled(): boolean;
}

export function emailGateSettingsFrom(settings: { get(key: string): string | undefined }): EmailGateSettings {
  return {
    gateEnabled: () => switchOn(settings.get(EMAIL_GATE_SETTING)),
    model: () => settings.get(EMAIL_GATE_MODEL_SETTING)?.trim() || EMAIL_GATE_DEFAULT_MODEL,
    bodiesEnabled: () => switchOn(settings.get(EMAIL_ENTRY_BODIES_SETTING)),
  };
}

export interface EmailGateAccess {
  ensureJudged(ids: readonly number[], waitMs: number): Promise<void>;
  records(ids: readonly number[]): Map<number, EmailGateRecord>;
  bodiesEnabled(): boolean;
}

export interface EmailGate extends EmailGateAccess {
  onFetchCompleted(event: EmailFetchCompleted): void;
  backfill(): void;
  idle(): Promise<void>;
}

export interface EmailGateOptions {
  db: () => Database.Database;
  models: HostModelCapabilities;
  settings: EmailGateSettings;
  now?: () => Date;
  judge?: typeof judgeEmail;
  recordEvent?: (input: RecordRuntimeEventInput) => void;
  timeoutMs?: number;
}

export function createEmailGate(options: EmailGateOptions): EmailGate {
  const now = options.now ?? (() => new Date());
  const judge = options.judge ?? judgeEmail;
  const recordEvent = options.recordEvent ?? recordRuntimeEvent;
  const urgent: number[] = [];
  const background: number[] = [];
  const jobs = new Map<number, { promise: Promise<void>; resolve: () => void }>();
  let running = 0;
  let idleWaiters: Array<() => void> = [];

  const needsJudging = (record: EmailGateRecord | undefined): boolean =>
    !record || (record.verdict === 'failed' && record.attempts < EMAIL_GATE_MAX_ATTEMPTS);

  async function run(id: number): Promise<void> {
    const db = options.db();
    if (!options.settings.gateEnabled()) return;
    if (!needsJudging(readGateRecords(db, [id]).get(id))) return;
    const input = readGateInputs(db, [id]).get(id);
    if (!input) return;
    const model = options.settings.model();
    const outcome = await judge(options.models, input, { model, timeoutMs: options.timeoutMs });
    saveGateOutcome(db, id, outcome, {
      model,
      promptVersion: EMAIL_GATE_PROMPT_VERSION,
      judgedAt: now().toISOString(),
    });
    if (outcome.verdict === 'failed') {
      const attempts = readGateRecords(db, [id]).get(id)?.attempts ?? 1;
      recordEvent({
        severity: 'warn',
        summary: `Mail gate could not judge email ${id}; its body stays withheld`,
        detail: { kind: 'email.gate-failed', emailId: id, attempts, model, error: outcome.failure ?? 'unknown' },
      });
    }
  }

  function pump(): void {
    while (running < EMAIL_GATE_CONCURRENCY) {
      const id = urgent.shift() ?? background.shift();
      if (id === undefined) break;
      running += 1;
      void run(id)
        .catch((err) => log.warn('Mail gate pass failed', { emailId: id, err }))
        .finally(() => {
          running -= 1;
          jobs.get(id)?.resolve();
          jobs.delete(id);
          pump();
        });
    }
    if (running === 0 && urgent.length === 0 && background.length === 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  function schedule(id: number, lane: 'urgent' | 'background'): Promise<void> {
    const existing = jobs.get(id);
    if (existing) {
      const index = background.indexOf(id);
      if (lane === 'urgent' && index >= 0) {
        background.splice(index, 1);
        urgent.push(id);
      }
      return existing.promise;
    }
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    jobs.set(id, { promise, resolve });
    (lane === 'urgent' ? urgent : background).push(id);
    return promise;
  }

  const active = () => options.settings.gateEnabled();
  const since = () => new Date(now().getTime() - EMAIL_GATE_BACKFILL_DAYS * 86_400_000).toISOString();

  return {
    async ensureJudged(ids, waitMs) {
      if (!options.settings.gateEnabled() || ids.length === 0) return;
      const records = readGateRecords(options.db(), ids);
      const pending = [...new Set(ids)].filter((id) => !records.has(id)).map((id) => schedule(id, 'urgent'));
      if (pending.length === 0) return;
      pump();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
    },
    records: (ids) => readGateRecords(options.db(), ids),
    bodiesEnabled: () => options.settings.bodiesEnabled(),
    onFetchCompleted(event) {
      if (!active()) return;
      const fresh = selectEmailsToJudge(event.db, {
        sinceIso: '1970-01-01T00:00:00.000Z',
        minId: event.previousMaxId,
        maxAttempts: EMAIL_GATE_MAX_ATTEMPTS,
        limit: FETCH_BATCH,
      });
      const older = selectEmailsToJudge(event.db, {
        sinceIso: since(),
        maxAttempts: EMAIL_GATE_MAX_ATTEMPTS,
        limit: FETCH_BATCH,
      }).filter((id) => id <= event.previousMaxId);
      const failedBefore = readGateRecords(event.db, older);
      const retries = older.filter((id) => failedBefore.has(id));
      for (const id of [...fresh, ...retries]) void schedule(id, 'background');
      pump();
    },
    backfill() {
      if (!active() || running > 0 || background.length > 0 || urgent.length > 0) return;
      const ids = selectEmailsToJudge(options.db(), {
        sinceIso: since(),
        maxAttempts: EMAIL_GATE_MAX_ATTEMPTS,
        limit: BACKFILL_BATCH,
      });
      for (const id of ids) void schedule(id, 'background');
      pump();
    },
    idle() {
      if (running === 0 && urgent.length === 0 && background.length === 0) return Promise.resolve();
      return new Promise<void>((resolve) => idleWaiters.push(resolve));
    },
  };
}
