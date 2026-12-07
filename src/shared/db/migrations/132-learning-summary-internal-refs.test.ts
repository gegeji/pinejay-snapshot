import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migration132StripInternalRefsFromLearningSummaries } from './132-learning-summary-internal-refs.js';
import { runMigrations } from './index.js';

let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = OFF');
  runMigrations(db);
});
afterEach(() => db.close());

function ledger(id: string, summary: string): void {
  const delivery = { kind: 'teaching', summary, goal_ids: ['g1'] };
  db.prepare(
    `INSERT INTO learning_delivery_ledger
       (operation_id, visible_message_out_id, course_key, learner_key, session_id, state_event, delivery_json,
        visible_status, state_status, provenance, prepared_at, created_at)
     VALUES (?, ?, 'course', 'learner', 'sess', 'teaching_delivered', ?, 'delivered', 'committed', 'runtime',
        '2026-01-01', '2026-01-01')`,
  ).run(id, id, JSON.stringify({ update: { event: 'teaching_delivered', delivery }, delivery }));
}
function frontier(learner: string, summary: string): void {
  db.prepare(
    `INSERT INTO learning_frontiers
       (course_key, learner_key, adapter_id, adapter_version, last_delivery_json, created_at, updated_at)
     VALUES ('course', ?, 'adapter', '1', ?, '2026-01-01', '2026-01-01')`,
  ).run(learner, JSON.stringify({ kind: 'teaching', summary, goal_ids: ['g1'] }));
}
const ledgerSummary = (id: string) =>
  JSON.parse(
    (
      db.prepare('SELECT delivery_json FROM learning_delivery_ledger WHERE operation_id = ?').get(id) as {
        delivery_json: string;
      }
    ).delivery_json,
  ) as { delivery: { summary: string }; update: { delivery: { summary: string } } };

describe('migration 132', () => {
  const cases: Array<[string, string]> = [
    ['message63继续m4，示例：对比柱状图与折线图', '示例：对比柱状图与折线图'],
    ['message65继续m4：讲解了配色', '讲解了配色'],
    ['message69继续m4 ，说明坐标轴', '说明坐标轴'],
    ['回应message49，补充了图例的作用', '补充了图例的作用'],
    ['回应message55：解释了比例尺', '解释了比例尺'],
    ['回应msg_62。给出了一个反例', '给出了一个反例'],
    ['message 63继续m4，说明了图例', '说明了图例'],
    ['message２０６继续ｍ４，对比了两种图表', '对比了两种图表'],
    ['回应ｍｅｓｓａｇｅ４９，补充了比例尺', '补充了比例尺'],
  ];

  it('removes the leading internal reference from stored summaries, keeps the rest and records the original', () => {
    cases.forEach(([original], index) => {
      ledger(`op-${index}`, original);
      frontier(`learner-${index}`, original);
    });
    ledger('op-clean', '讲解了对比与层次');
    frontier('learner-clean', 'Explained message passing');

    migration132StripInternalRefsFromLearningSummaries.up(db);

    cases.forEach(([original, cleaned], index) => {
      const row = ledgerSummary(`op-${index}`);
      expect(row.delivery.summary).toBe(cleaned);
      expect(row.update.delivery.summary).toBe(cleaned);
      const stored = db
        .prepare('SELECT last_delivery_json FROM learning_frontiers WHERE learner_key = ?')
        .get(`learner-${index}`) as { last_delivery_json: string };
      expect(JSON.parse(stored.last_delivery_json)).toMatchObject({ summary: cleaned, goal_ids: ['g1'] });
      expect(
        db
          .prepare(
            "SELECT original_summary, cleaned_summary FROM learning_summary_corrections WHERE source_table = 'learning_delivery_ledger' AND source_id = ?",
          )
          .get(`op-${index}`),
      ).toEqual({ original_summary: original, cleaned_summary: cleaned });
    });
    expect(ledgerSummary('op-clean').delivery.summary).toBe('讲解了对比与层次');
    expect(db.prepare('SELECT COUNT(*) AS n FROM learning_summary_corrections').get()).toEqual({ n: cases.length * 2 });
  });

  it('is idempotent and never overwrites a recorded original', () => {
    ledger('op-1', cases[0][0]);
    migration132StripInternalRefsFromLearningSummaries.up(db);
    const first = db.prepare('SELECT * FROM learning_summary_corrections').all();
    migration132StripInternalRefsFromLearningSummaries.up(db);
    expect(db.prepare('SELECT * FROM learning_summary_corrections').all()).toEqual(first);
    expect(ledgerSummary('op-1').delivery.summary).toBe(cases[0][1]);
  });
});
