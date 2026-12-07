import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyInitSchema } from './db/schema.js';
import { apply as chronicleApply, configurePathsForTest, _resetForTest } from './chronicle-writer.js';
import {
  applyReingest,
  fragmentCommandFor,
  planReingest,
  REINGEST_ACTOR,
  type ReingestItem,
} from './fragment-reingest.js';

let dir: string;
let chroniclePath: string;
let inbound: Database.Database;
let outbound: Database.Database;

const LOST = '-1000000000001:10681';
const KEPT = '-1000000000001:10683';

function insertInbound(id: string, kind: string, timestamp: string, content: unknown): void {
  inbound
    .prepare('INSERT INTO messages_in (id, kind, timestamp, content) VALUES (?, ?, ?, ?)')
    .run(id, kind, timestamp, typeof content === 'string' ? content : JSON.stringify(content));
}

function readonlyChronicle(): Database.Database {
  return new Database(chroniclePath, { readonly: true, fileMustExist: true });
}

function plan(ids: string[]): ReingestItem[] {
  const chronicle = readonlyChronicle();
  try {
    return planReingest({ inbound, outbound, chronicle, messageIds: ids, timezone: 'Asia/Shanghai' });
  } finally {
    chronicle.close();
  }
}

function countRows(sql: string, ...params: unknown[]): number {
  const db = readonlyChronicle();
  try {
    return (db.prepare(sql).get(...params) as { n: number }).n;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'chronicle-reingest-'));
  chroniclePath = path.join(dir, 'chronicle.db');
  const init = new Database(chroniclePath);
  applyInitSchema(init);
  init.close();
  _resetForTest();
  configurePathsForTest({ dbPath: chroniclePath });

  inbound = new Database(':memory:');
  inbound.exec('CREATE TABLE messages_in (id TEXT PRIMARY KEY, kind TEXT, timestamp TEXT, content TEXT)');
  outbound = new Database(':memory:');
  outbound.exec('CREATE TABLE messages_out (id TEXT PRIMARY KEY, seq INTEGER, kind TEXT, content TEXT)');

  insertInbound(LOST, 'chat', '2026-09-26T02:45:00.000Z', {
    text: '  下午和老李吃饭 ',
    attachments: [{ type: 'image', localPath: 'inbox/a.jpg', width: 800, height: 600 }],
  });
  insertInbound(KEPT, 'chat-sdk', '2026-09-25T17:30:00.000Z', { text: '早上跑步五公里' });
  insertInbound('cmd', 'chat', '2026-09-26T02:46:00.000Z', { text: '/status' });
  insertInbound('task', 'task', '2026-09-26T02:47:00.000Z', { prompt: 'x' });

  outbound.prepare("INSERT INTO messages_out (id, seq, kind, content) VALUES ('out-1', 2, 'chronicle_command', ?)").run(
    JSON.stringify({
      op: 'add-fragment-if-new',
      argv: ['下午和老李吃饭\n[image: /workspace/inbox/a.jpg 800x600]', JSON.stringify([LOST]), '2026-09-26', 'self'],
      actor: '对话官',
    }),
  );
});

afterEach(() => {
  inbound.close();
  outbound.close();
  _resetForTest();
  rmSync(dir, { recursive: true, force: true });
});

describe('fragmentCommandFor', () => {
  it('rebuilds the container command: trimmed text, attachment markers, local date, self flag', () => {
    expect(
      fragmentCommandFor(
        {
          id: 'm',
          kind: 'chat',
          timestamp: '2026-09-25T17:30:00.000Z',
          content: '{"text":"hi","attachments":[{"name":"a.pdf"}]}',
        },
        'Asia/Shanghai',
        REINGEST_ACTOR,
      ),
    ).toEqual({
      op: 'add-fragment-if-new',
      argv: ['hi\n[file: a.pdf]', '["m"]', '2026-09-26', 'self'],
      actor: 'host-reingest',
    });
  });
});

describe('chronicle reingest', () => {
  it('dry run reads the original text, reports missing and present fragments, and writes nothing', async () => {
    expect(
      await chronicleApply({
        op: 'add-fragment-if-new',
        argv: ['早上跑步五公里', JSON.stringify([KEPT]), '2026-09-26', 'self'],
        actor: '对话官',
      }),
    ).toMatchObject({ ok: true });
    const fragmentsBefore = countRows('SELECT COUNT(*) AS n FROM fragments');
    const auditBefore = countRows('SELECT COUNT(*) AS n FROM audit_log');

    const items = plan([LOST, KEPT, 'cmd', 'task', 'nope']);

    expect(items.map((item) => [item.messageId, item.status])).toEqual([
      [LOST, 'missing'],
      [KEPT, 'present'],
      ['cmd', 'not-archived'],
      ['task', 'not-archived'],
      ['nope', 'not-found'],
    ]);
    expect(items[0]).toMatchObject({
      matchesQueuedCommand: true,
      command: {
        argv: ['下午和老李吃饭\n[image: /workspace/inbox/a.jpg 800x600]', JSON.stringify([LOST]), '2026-09-26', 'self'],
      },
    });
    expect(items[1]!.existingFragmentId).toEqual(expect.any(Number));
    expect(items[1]!.matchesQueuedCommand).toBeNull();
    expect(countRows('SELECT COUNT(*) AS n FROM fragments')).toBe(fragmentsBefore);
    expect(countRows('SELECT COUNT(*) AS n FROM audit_log')).toBe(auditBefore);
  });

  it('apply writes each missing fragment once through the audited writer and a second run inserts nothing', async () => {
    const apply = (command: Parameters<typeof chronicleApply>[0]) => chronicleApply(command);

    const first = await applyReingest(plan([LOST, KEPT]), apply);
    expect(first).toEqual([
      expect.objectContaining({ messageId: LOST, result: 'inserted' }),
      expect.objectContaining({ messageId: KEPT, result: 'inserted' }),
    ]);
    expect(countRows('SELECT COUNT(*) AS n FROM fragments WHERE source_message_ids = ?', JSON.stringify([KEPT]))).toBe(
      1,
    );

    const rawText = (() => {
      const db = readonlyChronicle();
      try {
        return (
          db.prepare('SELECT raw_text FROM fragments WHERE source_message_ids = ?').get(JSON.stringify([LOST])) as {
            raw_text: string;
          }
        ).raw_text;
      } finally {
        db.close();
      }
    })();
    expect(rawText).toBe('下午和老李吃饭\n[image: /workspace/inbox/a.jpg 800x600]');
    expect(
      countRows("SELECT COUNT(*) AS n FROM audit_log WHERE actor = ? AND table_name = 'fragments'", REINGEST_ACTOR),
    ).toBe(2);

    expect(plan([LOST, KEPT]).map((item) => item.status)).toEqual(['present', 'present']);
    expect(await applyReingest(plan([LOST, KEPT]), apply)).toEqual([]);

    const stale = plan([LOST]).map((item) => ({ ...item, status: 'missing' as const }));
    expect(await applyReingest(stale, apply)).toEqual([expect.objectContaining({ result: 'already-present' })]);
    expect(countRows('SELECT COUNT(*) AS n FROM fragments WHERE source_message_ids = ?', JSON.stringify([LOST]))).toBe(
      1,
    );
  });

  it('reports a writer failure per message without stopping the rest', async () => {
    const outcomes = await applyReingest(plan([LOST, KEPT]), async (command) =>
      command.argv[1] === JSON.stringify([LOST])
        ? { ok: false, error: 'database is locked', code: 'CHRONICLE_INTERNAL_ERROR' }
        : { ok: true, stdout: 'Fragment #9 inserted' },
    );
    expect(outcomes.map((outcome) => [outcome.messageId, outcome.result])).toEqual([
      [LOST, 'failed'],
      [KEPT, 'inserted'],
    ]);
  });
});
