import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { apply } from './chronicle-writer.js';
import { authorizeContainerWrite, CHRONICLE_AGENT_GROUP_ID, CHRONICLE_COMPILER_GROUP_ID } from './db/access-policy.js';
import { getWritableDb } from './db/connection.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './db/test-support.js';
import { HANDOFF_REVOKE_ACTOR, runWikiHandoffPass, wikiHandoffSweep, type HandoffSource } from './wiki-handoff.js';

const NOW = new Date('2026-11-20T12:00:00.000Z');
let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('wiki-handoff-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

function fakeSource(mode: 'off' | 'review' | 'on') {
  const rows = new Map<
    string,
    { text: string; saidAt: string; status: string; fragmentId: number | null; retracted: boolean; error?: string }
  >();
  const source: HandoffSource & { rows: typeof rows; setMode(next: typeof mode): void } = {
    rows,
    setMode(next) {
      mode = next;
    },
    mode: () => mode,
    released: (limit) =>
      [...rows]
        .filter(([, row]) => row.status === 'released')
        .slice(0, limit)
        .map(([sourceKey, row]) => ({ sourceKey, text: row.text, saidAt: row.saidAt })),
    markWritten: (key, fragmentId) => {
      const row = rows.get(key)!;
      row.fragmentId = fragmentId;
      if (row.status === 'released') row.status = 'written';
    },
    markFailed: (key, error) => {
      rows.get(key)!.error = error;
    },
    pendingRetractions: (limit) =>
      [...rows]
        .filter(([, row]) => row.status === 'revoked' && row.fragmentId !== null && !row.retracted)
        .slice(0, limit)
        .map(([sourceKey, row]) => ({ sourceKey, fragmentId: row.fragmentId! })),
    markRetracted: (key) => {
      rows.get(key)!.retracted = true;
    },
  };
  return source;
}

function fragments() {
  return getWritableDb()
    .prepare(
      'SELECT id, raw_text, source_message_ids, conversation_date, is_self, statement_status FROM fragments ORDER BY id',
    )
    .all() as Record<string, unknown>[];
}

describe('the Chronicle pass over handed-in turns', () => {
  it('writes each released turn as one self fragment keyed by its source, dated in the install time zone', async () => {
    const source = fakeSource('on');
    source.rows.set('wiki:sess-read:1:5', {
      text: '示例师傅说第三条凳腿刨歪了',
      saidAt: '2026-11-10T20:30:00.000Z',
      status: 'released',
      fragmentId: null,
      retracted: false,
    });
    source.rows.set('lody:xs_1:0', {
      text: '示例师傅让我改做示例矮凳',
      saidAt: '2026-11-20T08:00:00.000Z',
      status: 'held',
      fragmentId: null,
      retracted: false,
    });
    const result = await runWikiHandoffPass({ source, apply, timezone: 'Asia/Shanghai', now: NOW });
    expect(result).toEqual({ written: 1, retracted: 0, failed: 0 });
    const [fragment] = fragments();
    expect(fragment).toMatchObject({
      raw_text: '示例师傅说第三条凳腿刨歪了',
      source_message_ids: JSON.stringify(['wiki:sess-read:1:5']),
      conversation_date: '2026-11-11',
      is_self: 1,
      statement_status: null,
    });
    expect(source.rows.get('wiki:sess-read:1:5')).toMatchObject({ status: 'written', fragmentId: fragment!.id });
    expect(source.rows.get('lody:xs_1:0')!.status).toBe('held');
    const audit = getWritableDb()
      .prepare(`SELECT actor FROM audit_log WHERE table_name = 'fragments' AND row_id = ?`)
      .get(String(fragment!.id)) as { actor: string };
    expect(audit.actor).toBe('wiki-handoff');
  });

  it('makes no second fragment when the same turn is written again', async () => {
    const first = await apply({
      op: 'add-handoff-fragment',
      argv: ['示例乙下周摆摊', 'wiki:s:0:1', '2026-11-20'],
      actor: 'wiki-handoff',
    });
    const again = await apply({
      op: 'add-handoff-fragment',
      argv: ['示例乙下周摆摊', 'wiki:s:0:1', '2026-11-20'],
      actor: 'wiki-handoff',
    });
    expect(first.ok && again.ok).toBe(true);
    const id = (first as { stdout: string }).stdout.match(/id=(\d+) \(inserted\)/)?.[1];
    expect((again as { stdout: string }).stdout).toBe(`Handoff fragment id=${id} (existing)`);
    expect(fragments()).toHaveLength(1);
  });

  it('writes nothing new while the switch is off, and stops writing once it is turned off', async () => {
    const source = fakeSource('off');
    source.rows.set('wiki:s:0:1', {
      text: '示例乙下周摆摊',
      saidAt: '2026-11-20T08:00:00.000Z',
      status: 'released',
      fragmentId: null,
      retracted: false,
    });
    expect(await runWikiHandoffPass({ source, apply, timezone: 'UTC', now: NOW })).toEqual({
      written: 0,
      retracted: 0,
      failed: 0,
    });
    expect(fragments()).toEqual([]);
    source.setMode('review');
    expect((await runWikiHandoffPass({ source, apply, timezone: 'UTC', now: NOW })).written).toBe(1);
  });

  it('refuses a source key without the wiki prefix and keeps the turn released for the next pass', async () => {
    const source = fakeSource('on');
    source.rows.set('["123"]', {
      text: 'x',
      saidAt: '2026-11-20T08:00:00.000Z',
      status: 'released',
      fragmentId: null,
      retracted: false,
    });
    expect((await runWikiHandoffPass({ source, apply, timezone: 'UTC', now: NOW })).failed).toBe(1);
    expect(source.rows.get('["123"]')).toMatchObject({
      status: 'released',
      error: expect.stringContaining('source_key'),
    });
    expect(fragments()).toEqual([]);
  });
});

describe('withdrawing a revoked hand-off', () => {
  function writtenFragmentWithStatements(): number {
    const db = getWritableDb();
    db.prepare(
      `INSERT INTO fragments (id, raw_text, source_message_ids, conversation_date, statement_status, created_at)
       VALUES (70, '示例师傅让我改做示例矮凳', '["lody:xs_1:0"]', '2026-11-20', 'extracted', '2026-11-20')`,
    ).run();
    db.exec(`INSERT INTO statements(id,fragment_id,subject_id,kind,content,excerpt,said_at,holder_id,created_at,created_by,span_start,span_end)
      VALUES (701,70,1,'happened','示例师傅让用户改做示例矮凳','示例师傅让我改做示例矮凳','2026-11-20',1,'2026-11-20','编纂官',0,12),
             (702,70,1,'plan','用户打算改做示例矮凳','改做示例矮凳','2026-11-20',1,'2026-11-20','编纂官',6,12)`);
    return 70;
  }

  it('retracts every statement on the fragment under its own name with an audit row, and keeps the fragment', async () => {
    const fragmentId = writtenFragmentWithStatements();
    const source = fakeSource('off');
    source.rows.set('lody:xs_1:0', {
      text: '…',
      saidAt: '2026-11-20T08:00:00.000Z',
      status: 'revoked',
      fragmentId,
      retracted: false,
    });
    expect(await runWikiHandoffPass({ source, apply, timezone: 'UTC', now: NOW })).toEqual({
      written: 0,
      retracted: 1,
      failed: 0,
    });
    const db = getWritableDb();
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM statements WHERE fragment_id = 70 AND retracted_at IS NULL').get(),
    ).toEqual({ n: 0 });
    expect(db.prepare('SELECT statement_status FROM fragments WHERE id = 70').get()).toEqual({
      statement_status: 'nothing_to_record',
    });
    const audits = db
      .prepare(`SELECT table_name, row_id FROM audit_log WHERE actor = ? ORDER BY id`)
      .all(HANDOFF_REVOKE_ACTOR) as { table_name: string; row_id: string }[];
    expect(audits).toEqual([
      { table_name: 'statements', row_id: '701' },
      { table_name: 'statements', row_id: '702' },
      { table_name: 'fragments', row_id: '70' },
    ]);
    expect(source.rows.get('lody:xs_1:0')!.retracted).toBe(true);
    const again = await apply({ op: 'retract-handoff-fragment', argv: ['70', 'again'], actor: HANDOFF_REVOKE_ACTOR });
    expect(again.ok).toBe(true);
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE actor = ?`).get(HANDOFF_REVOKE_ACTOR) as { n: number }).n,
    ).toBe(3);
  });

  it('refuses a fragment that did not come from the wiki, and one a compiler session holds now', async () => {
    const db = getWritableDb();
    db.prepare(
      `INSERT INTO fragments (id, raw_text, source_message_ids, conversation_date, created_at) VALUES (80, '我喝茶', '["in-1"]', '2026-11-20', '2026-11-20')`,
    ).run();
    expect(
      await apply({ op: 'retract-handoff-fragment', argv: ['80', 'x'], actor: HANDOFF_REVOKE_ACTOR }),
    ).toMatchObject({ ok: false });
    const fragmentId = writtenFragmentWithStatements();
    db.prepare(
      `INSERT INTO fragment_claims (fragment_id, session_id, claimed_at, lease_expires_at) VALUES (?, 'compiler-1', ?, '2999-01-01T00:00:00.000Z')`,
    ).run(fragmentId, NOW.toISOString());
    expect(
      await apply({ op: 'retract-handoff-fragment', argv: [String(fragmentId), 'x'], actor: HANDOFF_REVOKE_ACTOR }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('held by a compiler session') });
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM statements WHERE fragment_id = 70 AND retracted_at IS NULL').get(),
    ).toEqual({ n: 2 });
  });
});

describe('who may write a hand-off fragment', () => {
  it('is the Host alone: every container group and entry point is refused', () => {
    for (const op of ['add-handoff-fragment', 'retract-handoff-fragment']) {
      for (const agentGroupId of [CHRONICLE_AGENT_GROUP_ID, CHRONICLE_COMPILER_GROUP_ID, 'soul_agent']) {
        for (const route of ['bridge', 'outbound'] as const) {
          expect(authorizeContainerWrite({ op, agentGroupId, route })).toMatchObject({ ok: false });
        }
      }
    }
  });
});

describe('the sweep job', () => {
  it('runs one pass at a time and nothing while the wiki or Chronicle is not ready', async () => {
    const source = fakeSource('on');
    let ready = false;
    let calls = 0;
    const sweep = wikiHandoffSweep({
      ready: () => ready,
      source: () => {
        calls += 1;
        return source;
      },
      apply,
      timezone: () => 'UTC',
    });
    expect(sweep(NOW)).toBeUndefined();
    ready = true;
    const first = sweep(NOW);
    expect(sweep(NOW)).toBeUndefined();
    await first;
    await sweep(NOW);
    expect(calls).toBe(2);
  });
});
