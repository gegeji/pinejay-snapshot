import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { runGroundingGate } from '../host/chronicle-grounding.js';
import { getWritableDb } from './connection.js';
import {
  addEntityNegation,
  findActiveNegationFor,
  NEGATIONS_OPS,
  NEGATIONS_QUERY_OPS,
  removeEntityNegation,
} from './negations.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { insertTrace, logRead, queryRunActivity, TRACES_OPS, TRACES_QUERY_OPS } from './traces.js';
import { UPDATES_DELETES_OPS } from './updates-deletes.js';
import { addEntity, STRUCTURE_OPS } from './writes-structure.js';

let testDir: string;
let dbPath: string;

beforeEach(() => {
  ({ testDir, dbPath } = setupChronicleTestDb('negations-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

function lastAuditFor(table: string): Record<string, unknown> | undefined {
  return getWritableDb().prepare(`SELECT * FROM audit_log WHERE table_name = ? ORDER BY id DESC LIMIT 1`).get(table) as
    Record<string, unknown> | undefined;
}

describe('entity negations', () => {
  it('add-entity-negation inserts + audits; query lists active rows', () => {
    const r = addEntityNegation(
      { name: '示例地', variants: '["测试异名甲"]', reason: '语音识别错误', sourceEntityId: 188 },
      '对话官',
    );
    expect(r.id).toBeGreaterThan(0);

    const audit = lastAuditFor('entity_negations');
    expect(audit?.action).toBe('INSERT');
    expect(audit?.actor).toBe('对话官');

    const table = NEGATIONS_QUERY_OPS['query-entity-negations']([]);
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0].name).toBe('示例地');
  });

  it('blocks add-entity on canonical name, alias, and variant (whitespace-normalized)', () => {
    addEntityNegation({ name: '示例地', variants: '["测试异名甲"]', reason: '语音识别错误' }, '对话官');

    expect(() =>
      addEntity({ type: 'person', canonicalName: '示例地', displayName: '示例地', aliases: null }, '编纂官'),
    ).toThrow(/not allowed.*示例地.*negation #\d+/s);

    expect(() =>
      addEntity({ type: 'person', canonicalName: '某同事', displayName: '某同事', aliases: '["示例地"]' }, '编纂官'),
    ).toThrow(/not allowed/);

    expect(() =>
      addEntity({ type: 'person', canonicalName: '测 试异名甲', displayName: '测 试异名甲', aliases: null }, '编纂官'),
    ).toThrow(/not allowed/);

    expect(() =>
      addEntity({ type: 'organization', canonicalName: '示例地', displayName: '示例地', aliases: null }, '编纂官'),
    ).toThrow(/not allowed/);

    const count = getWritableDb()
      .prepare(`SELECT COUNT(*) AS c FROM entities WHERE canonical_name LIKE '蔡%'`)
      .get() as {
      c: number;
    };
    expect(count.c).toBe(0);
  });

  it('unblocks after remove-entity-negation (soft removal, audited)', () => {
    const neg = addEntityNegation({ name: '示例地', reason: '语音识别错误' }, '对话官');
    removeEntityNegation({ id: neg.id, reason: '确认是另一位真实同名同事' }, '对话官');

    const r = addEntity({ type: 'person', canonicalName: '示例地', displayName: '示例地', aliases: null }, '编纂官');
    expect(r.id).toBeGreaterThan(0);

    const all = NEGATIONS_QUERY_OPS['query-entity-negations'](['--all']);
    expect(all.rows).toHaveLength(1);
    expect(all.rows[0].removed_at).not.toBeNull();

    expect(() => removeEntityNegation({ id: neg.id, reason: 'again' }, '对话官')).toThrow(/already removed/);
  });

  it('blocks update-entity renames/aliases into a negated name but allows other fields', () => {
    addEntityNegation({ name: '示例地', reason: '语音识别错误' }, '对话官');
    const r = addEntity({ type: 'person', canonicalName: '同事甲', displayName: '同事甲', aliases: null }, '编纂官');

    expect(() => UPDATES_DELETES_OPS['update-entity']([String(r.id), 'canonical_name', '示例地'], '编纂官')).toThrow(
      /not allowed/,
    );
    expect(() => UPDATES_DELETES_OPS['update-entity']([String(r.id), 'aliases', '["示例地"]'], '编纂官')).toThrow(
      /not allowed/,
    );
    expect(() => UPDATES_DELETES_OPS['update-entity']([String(r.id), 'metadata', '{"k":1}'], '编纂官')).toThrow(
      /not allowed/,
    );
    const ok = UPDATES_DELETES_OPS['update-entity']([String(r.id), 'display_name', '同事乙'], '编纂官');
    expect(ok.message).toContain('Updated entities');
  });
});

describe('delete-entity negate form', () => {
  it('deletes and negates atomically; recreation is blocked', () => {
    const r = addEntity(
      { type: 'person', canonicalName: '示例地', displayName: '示例地', aliases: '["测试异名甲"]' },
      '编纂官',
    );

    const res = UPDATES_DELETES_OPS['delete-entity']([String(r.id), '用户确认非真实人物', 'negate'], '对话官');
    expect(res.message).toContain('negation#');

    const db = getWritableDb();
    const neg = db.prepare(`SELECT * FROM entity_negations WHERE removed_at IS NULL`).get() as Record<string, unknown>;
    expect(neg.name).toBe('示例地');
    expect(neg.variants).toBe('["测试异名甲"]');
    expect(neg.source_entity_id).toBe(r.id);
    expect(neg.reason).toBe('用户确认非真实人物');

    expect(() =>
      addEntity({ type: 'person', canonicalName: '示例地', displayName: '示例地', aliases: null }, '编纂官'),
    ).toThrow(/not allowed/);
    expect(() =>
      addEntity({ type: 'person', canonicalName: '测试异名甲', displayName: '测试异名甲', aliases: null }, '编纂官'),
    ).toThrow(/not allowed/);
  });

  it('plain delete-entity without negate keeps its original behavior', () => {
    const r = addEntity({ type: 'person', canonicalName: '张三', displayName: '张三', aliases: null }, '编纂官');
    const res = UPDATES_DELETES_OPS['delete-entity']([String(r.id), '普通删除'], '对话官');
    expect(res.message).not.toContain('negation#');
    const again = addEntity({ type: 'person', canonicalName: '张三', displayName: '张三', aliases: null }, '编纂官');
    expect(again.id).toBeGreaterThan(0);
  });

  it('rejects a non-literal third argument so typos cannot silently skip the negation', () => {
    const r = addEntity({ type: 'person', canonicalName: '李四', displayName: '李四', aliases: null }, '编纂官');
    expect(() => UPDATES_DELETES_OPS['delete-entity']([String(r.id), 'reason', 'negat'], '对话官')).toThrow(
      /must be the literal 'negate'/,
    );
  });

  it('negate is idempotent when the name is already negated', () => {
    addEntityNegation({ name: '王五', reason: '先手否定' }, '对话官');
    const db = getWritableDb();
    db.prepare(
      `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
       VALUES ('person', '王五', '王五', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run();
    const id = (db.prepare(`SELECT id FROM entities WHERE canonical_name = '王五'`).get() as { id: number }).id;

    const res = UPDATES_DELETES_OPS['delete-entity']([String(id), '清理', 'negate'], '对话官');
    expect(res.message).toContain('negation#');
    const count = db.prepare(`SELECT COUNT(*) AS c FROM entity_negations WHERE removed_at IS NULL`).get() as {
      c: number;
    };
    expect(count.c).toBe(1);
  });
});

describe('grounding negated_names injection', () => {
  it('surfaces negated names mentioned in the message, even with zero entity cards', () => {
    addEntityNegation({ name: '示例地', variants: '["测试异名甲"]', reason: '语音识别错误' }, '对话官');

    const hit = runGroundingGate('今天示例地又叫我准备数据', dbPath);
    expect(hit.payload).toContain('negated_names');
    expect(hit.payload).toContain('示例地');
    expect(hit.payload).toContain('voice-recognition errors');

    const variantHit = runGroundingGate('那个测试异名甲的事', dbPath);
    expect(variantHit.payload).toContain('"示例地"');

    const miss = runGroundingGate('完全无关的一句话', dbPath);
    expect(miss.payload).not.toContain('negated_names');
  });
});

describe('rationale audit tail', () => {
  it('appends rationale to the audit reason; omitting it keeps the legacy reason verbatim', () => {
    STRUCTURE_OPS['add-entity'](['place', '城市C', '城市C', '', '', '依据 fragment#955 两次提及'], '编纂官');
    expect(lastAuditFor('entities')?.reason).toBe('add-entity — 依据 fragment#955 两次提及');

    STRUCTURE_OPS['add-entity'](['place', '城市D', '城市D'], '编纂官');
    expect(lastAuditFor('entities')?.reason).toBe('add-entity');
  });
});

describe('read log + run activity', () => {
  it('log-read records rows and caps oversized argv', () => {
    const captured = JSON.stringify({ ok: true, payload: { columns: ['n'], rows: [{ n: 1 }] }, durationMs: 3 });
    logRead({
      agentGroupId: 'chronicle_agent',
      sessionId: 's1',
      requestId: 'request-1',
      op: 'query-sql',
      argv: ['SELECT 1'],
      ok: true,
      durationMs: 3,
      resultJson: captured,
      resultRows: 1,
      resultBytes: Buffer.byteLength(captured),
    });
    const big = 'x'.repeat(5000);
    TRACES_OPS['log-read'](
      [JSON.stringify({ session_id: 's1', op: 'query-sql', argv: [big], ok: false, error: 'boom' })],
      'host-read-log',
    );

    const rows = getWritableDb().prepare(`SELECT * FROM chronicle_read_log ORDER BY id`).all() as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(2);
    expect(rows[0].op).toBe('query-sql');
    expect(rows[0].ok).toBe(1);
    expect(rows[0].request_id).toBe('request-1');
    expect(rows[0].result_json).toBe(captured);
    expect(rows[0].result_rows).toBe(1);
    expect(rows[0].result_bytes).toBe(Buffer.byteLength(captured));
    expect(rows[1].ok).toBe(0);
    expect(String(rows[1].argv)).toContain('…[truncated]');
    expect(Buffer.byteLength(String(rows[1].argv), 'utf8')).toBeLessThanOrEqual(2048);
  });

  it('query-run-activity reconstructs a turn: trace + windowed reads + writes', () => {
    insertTrace({
      turnId: 'turn-1',
      sessionId: 'sess-1',
      actor: '编纂官-cron-2h',
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    });
    logRead({ sessionId: 'sess-1', op: 'query-fragment-batches', argv: ['8'], ok: true });
    STRUCTURE_OPS['add-entity'](['place', '窗口内地点', '窗口内地点', '', '', '依据B'], '编纂官-cron-2h');

    const result = queryRunActivity('turn-1');
    expect(result.sections).toHaveLength(3);
    const [trace, reads, writes] = result.sections;
    expect(trace.table.rows[0].turn_id).toBe('turn-1');
    expect(reads.heading).toBe('Reads (1)');
    expect(reads.table.rows[0].op).toBe('query-fragment-batches');
    expect(writes.table.rows.some((r) => String(r.reason).includes('依据B'))).toBe(true);

    expect(() => queryRunActivity('nope')).toThrow(/not found/);
    expect(TRACES_QUERY_OPS['query-run-activity']).toBeDefined();
  });
});

describe('robustness', () => {
  it('findActiveNegationFor degrades to null when the table is missing', () => {
    const db = getWritableDb();
    db.exec(`DROP INDEX idx_entity_negations_active; DROP TABLE entity_negations;`);
    expect(findActiveNegationFor(db, ['示例地'])).toBeNull();
    const r = addEntity({ type: 'person', canonicalName: '示例地', displayName: '示例地', aliases: null }, '编纂官');
    expect(r.id).toBeGreaterThan(0);
  });

  it('NEGATIONS_OPS argv surface round-trips', () => {
    const added = NEGATIONS_OPS['add-entity-negation'](['某错名', '["变体"]', '语音识别错误', '42'], '对话官');
    expect(added.message).toContain('某错名');
    const row = getWritableDb().prepare(`SELECT * FROM entity_negations`).get() as Record<string, unknown>;
    NEGATIONS_OPS['remove-entity-negation']([String(row.id), '解除'], '对话官');
    const after = getWritableDb().prepare(`SELECT removed_at FROM entity_negations`).get() as Record<string, unknown>;
    expect(after.removed_at).not.toBeNull();
  });
});
