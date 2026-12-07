import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, getDb } from '../../shared/db/index.js';
import { createLogicalChannel, createLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import type { EudicWord } from '../eudic/types.js';
import type { WordbankPhrase } from './wordbank.js';

import { runWordDaily, wordDailyMessageId, type RunWordDailyDeps, type WordDailyHost } from './digest.js';
import { createWordDailyJob } from './extension.js';
import type { WordPool } from './sample.js';
import type { WordDailySettings } from './settings.js';
import { batchExists, importLegacyPushHistory, lastQueuedAtByKey } from './store.js';
import type { FetchImpl } from './tatoeba.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const NOW = new Date('2026-06-27T08:00:00Z');
const TODAY = '2026-06-27';
const GROUP = 'qa_vocab';
const CHANNEL = 'qa_vocab_channel';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'word-daily-digest-'));
  initMigratedTestDb();
  const at = '2026-06-01T00:00:00.000Z';
  createAgentGroup({ id: GROUP, name: 'Vocab', folder: GROUP, created_at: at });
  createMessagingGroup({
    id: 'mg-vocab',
    channel_type: 'telegram',
    platform_id: 'telegram:-1001',
    name: 'Vocab',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: at,
  });
  createLogicalChannel({ id: CHANNEL, name: 'Vocab', kind: 'front', agent_group_id: GROUP, created_at: at });
  createLogicalChannelBinding({
    id: 'lcb-vocab',
    logical_channel_id: CHANNEL,
    channel_type: 'telegram',
    platform_id: 'telegram:-1001',
    thread_id: 'telegram:-1001:42',
    role: 'primary',
    created_at: at,
  });
});
afterEach(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

function aiPhrase(expression: string, createdAt = '2026-06-26T00:00:00Z'): WordbankPhrase {
  return {
    id: expression,
    createdAt,
    expression,
    requestedExpression: expression,
    language: 'en',
    topic: 't',
    source: { title: 'SA', location: '', url: '', date: '' },
    quote: `Context for ${expression}.`,
    meaning: '中文',
    explanation: `Means ${expression}.`,
    simpleRewrite: '',
    tags: [],
  };
}
function eudicWord(word: string, over: Partial<EudicWord> = {}): EudicWord {
  return { word, phon: 'p', exp: `def ${word}`, context: '', star: 0, addTime: '', ...over };
}

function fakeHost() {
  const queued = new Set<string>();
  const send = vi.fn((_group: string, _session: string, message: { id: string; content: string }) => {
    queued.add(message.id);
    return { messageId: message.id, created: true };
  });
  const resolve = vi.fn(() => ({ sessionId: 'sess-vocab', created: false }));
  const host: WordDailyHost = {
    messages: { send, queued: (_group, _session, id) => queued.has(id) },
    sessions: { resolve },
  };
  return { host, send, resolve, queued };
}

function settings(over: Partial<WordDailySettings> = {}): WordDailySettings {
  return { hour: 8, count: 5, aiMax: undefined, targetChannelId: CHANNEL, ...over };
}

function deps(
  pool: WordPool,
  over: Partial<RunWordDailyDeps> = {},
): RunWordDailyDeps & { send: ReturnType<typeof vi.fn> } {
  const { host, send } = fakeHost();
  return {
    now: NOW,
    date: TODAY,
    settings: settings(),
    host,
    recordEvent: vi.fn(),
    tatoebaCachePath: path.join(dir, 'cache', 'tatoeba-cache.json'),
    loadPool: () => pool,
    fetchImpl: vi.fn<FetchImpl>(),
    send,
    ...over,
  };
}

describe('runWordDaily', () => {
  it('queues the day through the target channel session and records the batch', async () => {
    const fetchImpl = vi.fn<FetchImpl>().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ text: 'A real corpus sentence with beta inside it.' }] }),
    });
    const recordEvent = vi.fn();
    const d = deps({ phrases: [aiPhrase('alpha')], eudic: [eudicWord('beta')] }, { fetchImpl, recordEvent });
    const result = await runWordDaily(d);

    expect(result).toEqual({ status: 'queued', itemCount: 2, messageIds: [wordDailyMessageId(TODAY, 1)] });
    expect(d.send).toHaveBeenCalledTimes(1);
    const [group, session, message] = d.send.mock.calls[0];
    expect([group, session]).toEqual([GROUP, 'sess-vocab']);
    expect(message).toMatchObject({
      id: 'word-daily:2026-06-27:1',
      kind: 'chat',
      channelType: 'telegram',
      platformId: 'telegram:-1001',
      threadId: 'telegram:-1001:42',
    });
    const text = JSON.parse(message.content).text as string;
    expect(text).toContain('Context for alpha.');
    expect(text).toContain('A real corpus sentence with beta inside it.');

    expect(batchExists(TODAY)).toBe(true);
    expect([...lastQueuedAtByKey().keys()].sort()).toEqual(['alpha', 'beta']);
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.objectContaining({ kind: 'word-daily.queued', itemCount: 2 }) }),
    );
  });

  it('resolves the session of the target logical channel', async () => {
    const { host, resolve } = fakeHost();
    await runWordDaily(deps({ phrases: [aiPhrase('alpha')], eudic: [] }, { host }));
    expect(resolve).toHaveBeenCalledWith(GROUP, {
      kind: 'logical-channel',
      logicalChannelId: CHANNEL,
      messagingGroupId: 'mg-vocab',
      threadId: 'telegram:-1001:42',
    });
  });

  it('does not queue a message again when a run repeats after a crash before recording', async () => {
    const { host, send, queued } = fakeHost();
    queued.add(wordDailyMessageId(TODAY, 1));
    const result = await runWordDaily(deps({ phrases: [aiPhrase('alpha')], eudic: [] }, { host }));
    expect(result.status).toBe('queued');
    expect(send).not.toHaveBeenCalled();
    expect(batchExists(TODAY)).toBe(true);
  });

  it('reports an unavailable target without sampling or sending', async () => {
    const recordEvent = vi.fn();
    const loadPool = vi.fn(() => ({ phrases: [aiPhrase('alpha')], eudic: [] }));
    const d = deps(
      { phrases: [], eudic: [] },
      { settings: settings({ targetChannelId: 'word-daily' }), recordEvent, loadPool },
    );
    expect(await runWordDaily(d)).toEqual({ status: 'target-unavailable', reason: 'no-channel' });
    expect(loadPool).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'warn',
        detail: {
          kind: 'word-daily.target-unavailable',
          date: TODAY,
          targetChannelId: 'word-daily',
          reason: 'no-channel',
        },
      }),
    );
  });

  it('records nothing when the pool is empty, so a later tick can still serve the day', async () => {
    const d = deps({ phrases: [], eudic: [] });
    expect(await runWordDaily(d)).toEqual({ status: 'empty' });
    expect(batchExists(TODAY)).toBe(false);
  });

  it('rotates through AI phrases beyond the newest sixty', async () => {
    const phrases = Array.from({ length: 70 }, (_, i) =>
      aiPhrase(
        `p${String(i).padStart(2, '0')}`,
        `2026-06-${String(26 - Math.floor(i / 10)).padStart(2, '0')}T00:00:00Z`,
      ),
    );
    const yesterday = '2026-06-26';
    getDb()
      .prepare(
        `INSERT INTO word_daily_batches (date, origin, item_count, queued_at) VALUES (?, 'legacy-import', 60, ?)`,
      )
      .run(yesterday, '2026-06-26T00:00:00.000Z');
    const insert = getDb().prepare(
      'INSERT INTO word_daily_items (date, ordinal, item_key, source) VALUES (?, ?, ?, ?)',
    );
    phrases.slice(0, 60).forEach((p, i) => insert.run(yesterday, i + 1, p.expression, 'ai'));

    const d = deps({ phrases, eudic: [] });
    await runWordDaily(d);
    const text = JSON.parse(d.send.mock.calls[0][2].content).text as string;
    for (const p of phrases.slice(60, 65)) expect(text).toContain(p.expression);
  });
});

describe('importLegacyPushHistory', () => {
  it('imports each dated day once and keeps the rotation order', () => {
    const file = path.join(dir, 'push-history.json');
    writeFileSync(
      file,
      JSON.stringify({
        items: [
          { key: 'old', source: 'ai', pushedAt: '2026-06-25T00:00:01Z', date: '2026-06-25' },
          { key: 'older-eudic', source: 'eudic', pushedAt: '2026-06-25T00:00:01Z', date: '2026-06-25' },
          { key: 'new', source: 'ai', pushedAt: '2026-06-26T00:00:01Z', date: '2026-06-26' },
          { key: 'old', source: 'ai', pushedAt: '2026-06-26T00:00:01Z', date: '2026-06-26' },
          { key: 'broken' },
        ],
      }),
    );
    expect(importLegacyPushHistory(file)).toEqual({ status: 'imported', batches: 2, items: 4 });
    expect(batchExists('2026-06-26')).toBe(true);
    expect(Object.fromEntries(lastQueuedAtByKey())).toEqual({
      old: '2026-06-26T00:00:01Z',
      'older-eudic': '2026-06-25T00:00:01Z',
      new: '2026-06-26T00:00:01Z',
    });
    expect(importLegacyPushHistory(file)).toEqual({ status: 'skipped', reason: 'table-not-empty' });
  });

  it('skips a missing or unreadable file', () => {
    expect(importLegacyPushHistory(path.join(dir, 'none.json'))).toEqual({ status: 'skipped', reason: 'no-file' });
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, '{');
    expect(importLegacyPushHistory(bad)).toEqual({ status: 'skipped', reason: 'unreadable' });
  });

  it('a day imported from the old record counts as served', async () => {
    const file = path.join(dir, 'push-history.json');
    writeFileSync(
      file,
      JSON.stringify({ items: [{ key: 'x', source: 'ai', pushedAt: NOW.toISOString(), date: TODAY }] }),
    );
    importLegacyPushHistory(file);
    const run = vi.fn();
    const job = createWordDailyJob({
      settings: () => undefined,
      host: fakeHost().host,
      recordEvent: vi.fn(),
      tatoebaCachePath: () => path.join(dir, 'cache.json'),
      legacyTatoebaCachePath: () => undefined,
      loadPool: () => ({ phrases: [], eudic: [] }),
      timezone: 'UTC',
      run,
    });
    expect(job({ now: NOW })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });
});

describe('word-daily sweep job', () => {
  function job(over: Partial<Parameters<typeof createWordDailyJob>[0]> = {}) {
    return createWordDailyJob({
      settings: (key) => ({ WORD_DAILY_HOUR: '8', WORD_DAILY_DELIVER_VIA: CHANNEL })[key],
      host: fakeHost().host,
      recordEvent: vi.fn(),
      tatoebaCachePath: () => path.join(dir, 'cache.json'),
      legacyTatoebaCachePath: () => undefined,
      loadPool: () => ({ phrases: [], eudic: [] }),
      timezone: 'UTC',
      ...over,
    });
  }

  it('does nothing before the hour, in a rehearsal, or once the day is served', async () => {
    const run = vi.fn(async () => ({ status: 'empty' as const }));
    const tick = job({ run });
    expect(tick({ now: new Date('2026-06-27T07:59:00Z') })).toBeUndefined();
    expect(tick({ now: NOW, rehearsal: true })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();

    await tick({ now: NOW });
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ date: TODAY, settings: expect.objectContaining({ targetChannelId: CHANNEL }) }),
    );
  });

  it('reads the hour on every tick, so a changed setting needs no restart', () => {
    let hour = '9';
    const run = vi.fn(async () => ({ status: 'empty' as const }));
    const tick = job({ settings: (key) => (key === 'WORD_DAILY_HOUR' ? hour : undefined), run });
    expect(tick({ now: NOW })).toBeUndefined();
    hour = '8';
    expect(tick({ now: NOW })).toBeDefined();
  });

  it('reports an unavailable target once per day and tries again the next day', async () => {
    const run = vi.fn(async () => ({ status: 'target-unavailable' as const, reason: 'no-binding' as const }));
    const tick = job({ run });
    await tick({ now: NOW });
    expect(tick({ now: new Date('2026-06-27T09:00:00Z') })).toBeUndefined();
    await tick({ now: new Date('2026-06-28T08:00:00Z') });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('retries an empty pool on the next tick', async () => {
    const run = vi.fn(async () => ({ status: 'empty' as const }));
    const tick = job({ run });
    await tick({ now: NOW });
    await tick({ now: new Date('2026-06-27T08:01:00Z') });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('serves a day once across a restart: a new job sees the recorded batch', async () => {
    await runWordDaily(deps({ phrases: [aiPhrase('alpha')], eudic: [] }));
    const afterRestart = vi.fn();
    expect(job({ run: afterRestart })({ now: new Date('2026-06-27T12:00:00Z') })).toBeUndefined();
    expect(afterRestart).not.toHaveBeenCalled();
  });
});
