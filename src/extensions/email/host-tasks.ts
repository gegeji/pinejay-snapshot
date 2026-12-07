import type Database from 'better-sqlite3';

import type { EmailAccountConfig } from './config.js';
import { runUrgentEmailPush } from './digest.js';
import { recordRuntimeEvent, type RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { fetchConfiguredEmails, type ConfiguredEmailFetchOptions, type EmailAccountFetchResult } from './fetcher.js';
import { notifyEmailFetchCompleted } from './fetch-listeners.js';
import {
  insertEmailItems,
  selectMaxEmailId,
  selectStoredProviderIds,
  selectUrgentCandidateEmails,
  type EmailItemInput,
} from './queries.js';
import { detectUrgency, type UrgencyConfig } from './urgent.js';
import { emailReminderChoice, inferEmailReminderCategory } from './reading-reminders.js';

export interface EmailFetchTaskOptions {
  accounts: EmailAccountConfig[];
  urgent: UrgencyConfig;
  delivery: { logical_channel: string } | null;
  since: Date;
  sinceByAccount?: ReadonlyMap<string, Date>;
  fetchEmails?: (
    accounts: EmailAccountConfig[],
    since: Date,
    context: ConfiguredEmailFetchOptions,
  ) => Promise<EmailItemInput[]>;
  recordEvent?: (input: RecordRuntimeEventInput) => void;
  now?: () => Date;
  pushUrgent?: typeof runUrgentEmailPush;
}

export async function runEmailFetchTask(
  db: Database.Database,
  opts: EmailFetchTaskOptions,
): Promise<{ inserted: number; urgent: number; complete: boolean; incompleteAccounts: Set<string> }> {
  const incompleteAccounts = new Set<string>();
  const now = opts.now ?? (() => new Date());
  const startedAt = now();
  const accountResults: EmailAccountFetchResult[] = [];
  const fetched = await (opts.fetchEmails ?? fetchConfiguredEmails)(opts.accounts, opts.since, {
    sinceByAccount: opts.sinceByAccount,
    storedProviderIds: (account, ids) => selectStoredProviderIds(db, account, ids),
    reportIncomplete: (account) => incompleteAccounts.add(account),
    onAccountResult: (result) => accountResults.push(result),
  });
  const complete = incompleteAccounts.size === 0;
  const previousMaxId = selectMaxEmailId(db);
  const inserted = insertEmailItems(db, fetched);
  recordFetchCompleted(opts.recordEvent ?? recordRuntimeEvent, {
    accounts: accountResults,
    inserted,
    complete,
    lookbackHours: Math.round(((startedAt.getTime() - opts.since.getTime()) / 3_600_000) * 10) / 10,
    durationMs: now().getTime() - startedAt.getTime(),
  });

  if (!opts.delivery) {
    notifyEmailFetchCompleted({ db, previousMaxId, inserted });
    return { inserted, urgent: 0, complete, incompleteAccounts };
  }

  const rows = selectUrgentCandidateEmails(db, { limit: 200 });
  const urgentRows = rows.filter((row) => {
    const preference = emailReminderChoice(db, row.from_email, inferEmailReminderCategory(row.from_email, row.subject));
    return (
      preference === 'urgent' || (preference !== 'digest' && preference !== 'mute' && detectUrgency(row, opts.urgent))
    );
  });
  if (urgentRows.length > 0) {
    await (opts.pushUrgent ?? runUrgentEmailPush)(
      db,
      urgentRows.map((row) => row.id),
      {
        logicalChannelId: opts.delivery.logical_channel,
        urgency: opts.urgent,
      },
    );
  }

  notifyEmailFetchCompleted({ db, previousMaxId, inserted });
  return { inserted, urgent: urgentRows.length, complete, incompleteAccounts };
}

function recordFetchCompleted(
  record: (input: RecordRuntimeEventInput) => void,
  result: {
    accounts: EmailAccountFetchResult[];
    inserted: number;
    complete: boolean;
    lookbackHours: number;
    durationMs: number;
  },
): void {
  const parts = result.accounts.map((a) =>
    a.status === 'ok'
      ? a.listed === null
        ? `${a.account} 取到 ${a.fetched} 封`
        : `${a.account} 列出 ${a.listed} 封，跳过已存 ${a.alreadyStored ?? 0}，下载 ${a.fetched}${a.deferred ? `，留待下轮 ${a.deferred}` : ''}`
      : `${a.account} ${a.status === 'cooldown' ? '退避中未抓取' : a.status === 'rate-limited' ? `被限流，已下载 ${a.fetched}` : '抓取失败'}`,
  );
  record({
    severity: 'info',
    summary: `邮件抓取完成，新入库 ${result.inserted} 封：${parts.join('；') || '没有邮箱'}`,
    detail: { kind: 'email.fetch-completed', ...result },
  });
}
