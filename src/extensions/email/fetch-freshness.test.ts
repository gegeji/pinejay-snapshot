import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { inspectEmailConfig, type EmailConfigInspection } from './config.js';
import {
  _testOnly_resetEmailFetchFreshnessJob,
  checkEmailFetchFreshness,
  feedDbHasFetchedEmail,
  runEmailFetchFreshnessJob,
  type EmailFetchFreshnessDeps,
} from './fetch-freshness.js';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-10-04T02:00:00Z');

const loaded = (ids: string[] = ['gmail', 'qq']): EmailConfigInspection => ({
  status: 'loaded',
  configPath: '/code/config/email-accounts.yaml',
  config: {
    accounts: ids.map((id) => ({ id, type: 'gmail', label: id, credentialsDir: '/x' })),
    urgent: { urgent_senders: [], urgent_keywords: [], provider_importance_is_urgent: false },
    delivery: null,
  },
});
const missing: EmailConfigInspection = {
  status: 'missing',
  configPath: '/code/config/email-accounts.yaml',
  error: 'file does not exist',
};

let dir: string;
let events: RecordRuntimeEventInput[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'email-fetch-freshness-'));
  events = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function check(overrides: Partial<EmailFetchFreshnessDeps> & { at: number }) {
  const { at, ...rest } = overrides;
  return checkEmailFetchFreshness({
    now: () => new Date(at),
    timezone: 'Asia/Shanghai',
    hasFetchedEmail: () => true,
    inspectConfig: () => loaded(),
    lastSuccessfulFetchAtMs: () => at - HOUR,
    statePath: path.join(dir, 'state.json'),
    recordEvent: (input) => events.push(input),
    ...rest,
  });
}

const detail = (i: number) => events[i].detail as unknown as Record<string, unknown>;

describe('email fetch freshness', () => {
  it('alerts config-missing when a used install loses its config file', () => {
    const health = check({ at: T0, inspectConfig: () => missing, lastSuccessfulFetchAtMs: () => T0 - 16 * 24 * HOUR });
    expect(health.status).toBe('stale');
    expect(events).toHaveLength(1);
    expect(events[0].severity).toBe('warn');
    expect(events[0].summary).toBe('邮件配置文件缺失，邮件抓取已停止；上次成功抓取在 384 小时前');
    expect(detail(0)).toMatchObject({
      kind: 'email.fetch-stale',
      reason: 'config-missing',
      configPath: '/code/config/email-accounts.yaml',
      lastSuccessfulFetchAt: new Date(T0 - 16 * 24 * HOUR).toISOString(),
      staleHours: 384,
      accounts: '',
    });
  });

  it('never alerts an install that has not fetched any email', () => {
    const health = check({ at: T0, hasFetchedEmail: () => false, inspectConfig: () => missing });
    expect(health.status).toBe('unused');
    expect(events).toHaveLength(0);
    expect(fs.existsSync(path.join(dir, 'state.json'))).toBe(false);
  });

  it('alerts no-successful-fetch after six hours, not before', () => {
    check({ at: T0, lastSuccessfulFetchAtMs: () => T0 - 6 * HOUR });
    expect(events).toHaveLength(0);
    check({ at: T0, lastSuccessfulFetchAtMs: () => T0 - 7 * HOUR });
    expect(events).toHaveLength(1);
    expect(events[0].summary).toBe('邮件已 7 小时没有成功抓取');
    expect(detail(0)).toMatchObject({ reason: 'no-successful-fetch', staleHours: 7, accounts: 'gmail,qq' });
  });

  it('counts from the first check when no successful fetch was ever recorded', () => {
    check({ at: T0, lastSuccessfulFetchAtMs: () => null });
    check({ at: T0 + 5 * HOUR, lastSuccessfulFetchAtMs: () => null });
    expect(events).toHaveLength(0);
    check({ at: T0 + 7 * HOUR, lastSuccessfulFetchAtMs: () => null });
    expect(events).toHaveLength(1);
    expect(detail(0)).toMatchObject({ reason: 'no-successful-fetch', lastSuccessfulFetchAt: null, staleHours: null });
  });

  it('repeats once per local day while stale, survives a restart, and announces recovery', () => {
    const stalled = { inspectConfig: () => missing, lastSuccessfulFetchAtMs: () => T0 - 24 * HOUR };
    check({ at: T0, ...stalled });
    check({ at: T0 + 2 * HOUR, ...stalled });
    check({ at: T0 + 13 * HOUR, ...stalled });
    expect(events).toHaveLength(1);
    check({ at: T0 + 15 * HOUR, ...stalled });
    expect(events).toHaveLength(2);
    expect(detail(1).kind).toBe('email.fetch-stale');

    const fetchedAt = T0 + 16 * HOUR;
    check({ at: fetchedAt + 60_000, lastSuccessfulFetchAtMs: () => fetchedAt });
    expect(events).toHaveLength(3);
    expect(events[2].summary).toBe('邮件抓取已恢复');
    expect(events[2].severity).toBe('warn');
    expect(detail(2)).toMatchObject({
      kind: 'email.fetch-recovered',
      reason: 'config-missing',
      lastSuccessfulFetchAt: new Date(fetchedAt).toISOString(),
    });
    check({ at: fetchedAt + HOUR, lastSuccessfulFetchAtMs: () => fetchedAt });
    expect(events).toHaveLength(3);
  });

  it('does not re-announce a restored config that has not fetched yet', () => {
    check({ at: T0, inspectConfig: () => missing, lastSuccessfulFetchAtMs: () => T0 - 48 * HOUR });
    check({ at: T0 + HOUR, lastSuccessfulFetchAtMs: () => T0 - 48 * HOUR });
    expect(events).toHaveLength(1);
    check({ at: T0 + 2 * HOUR, inspectConfig: () => missing, lastSuccessfulFetchAtMs: () => T0 - 48 * HOUR });
    expect(events).toHaveLength(2);
  });

  it('ends the alert when the config turns email off on purpose', () => {
    check({ at: T0, inspectConfig: () => missing, lastSuccessfulFetchAtMs: () => T0 - 48 * HOUR });
    check({ at: T0 + HOUR, inspectConfig: () => loaded([]) });
    expect(events.map((e) => (e.detail as { kind: string }).kind)).toEqual([
      'email.fetch-stale',
      'email.fetch-recovered',
    ]);
    expect(events[1].summary).toBe('邮件配置已改为不抓取，停抓告警解除');
  });
});

describe('inspectEmailConfig', () => {
  it('tells a missing file from an unreadable one', () => {
    expect(inspectEmailConfig(dir).status).toBe('missing');
    fs.mkdirSync(path.join(dir, 'config'));
    const file = path.join(dir, 'config', 'email-accounts.yaml');
    fs.writeFileSync(file, '');
    expect(inspectEmailConfig(dir)).toMatchObject({ status: 'unparseable', error: 'file is empty' });
    fs.writeFileSync(file, 'accounts: [unclosed\n');
    expect(inspectEmailConfig(dir).status).toBe('unparseable');
    fs.writeFileSync(
      file,
      'accounts:\n  - id: qq\n    type: imap\n    label: QQ\n    host: h\n    port: 993\n    user: u\n    passwordFile: /p\n    tls: true\n',
    );
    const result = inspectEmailConfig(dir);
    expect(result.status).toBe('loaded');
    expect(result.status === 'loaded' && result.config.accounts.map((a) => a.id)).toEqual(['qq']);
  });
});

describe('feedDbHasFetchedEmail', () => {
  it('is false without the table or rows, true with a row', () => {
    const db = new Database(':memory:');
    expect(feedDbHasFetchedEmail(db)).toBe(false);
    db.exec('CREATE TABLE email_items (id INTEGER PRIMARY KEY)');
    expect(feedDbHasFetchedEmail(db)).toBe(false);
    db.exec('INSERT INTO email_items (id) VALUES (1)');
    expect(feedDbHasFetchedEmail(db)).toBe(true);
    db.close();
  });
});

describe('sweep job', () => {
  it('skips rehearsal installs and checks at most every 30 minutes', () => {
    _testOnly_resetEmailFetchFreshnessJob();
    const run = vi.fn();
    runEmailFetchFreshnessJob({ now: new Date(T0), rehearsal: true }, run);
    expect(run).not.toHaveBeenCalled();
    runEmailFetchFreshnessJob({ now: new Date(T0) }, run);
    runEmailFetchFreshnessJob({ now: new Date(T0 + 29 * 60_000) }, run);
    expect(run).toHaveBeenCalledTimes(1);
    runEmailFetchFreshnessJob({ now: new Date(T0 + 30 * 60_000) }, run);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
