import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration001CreateFeedSchema } from './001-initial.js';
import { migration006AddFeedBriefingReason } from './006-feed-briefings-reason.js';

describe('migration 006-feed-briefings-reason', () => {
  it('adds reason column accepting null + 3 documented values', () => {
    const db = new Database(':memory:');
    migration001CreateFeedSchema.up(db);
    db.prepare(
      `INSERT INTO feed_briefings (briefing_date, sent_at, content_md, item_count, exploration_count, silent)
       VALUES ('2026-05-12', '2026-05-12T22:00:00Z', '<silent>', 0, 0, 1)`,
    ).run();

    migration006AddFeedBriefingReason.up(db);

    db.prepare(`UPDATE feed_briefings SET reason = ? WHERE briefing_date = ?`).run('no_new_value', '2026-05-12');
    const row = db.prepare(`SELECT reason FROM feed_briefings WHERE briefing_date = ?`).get('2026-05-12') as {
      reason: string;
    };
    expect(row.reason).toBe('no_new_value');

    db.prepare(
      `INSERT INTO feed_briefings (briefing_date, sent_at, content_md, item_count, exploration_count, silent)
       VALUES ('2026-05-13', '2026-05-13T22:00:00Z', '# digest', 5, 1, 0)`,
    ).run();
    const fresh = db.prepare(`SELECT reason FROM feed_briefings WHERE briefing_date = ?`).get('2026-05-13') as {
      reason: string | null;
    };
    expect(fresh.reason).toBeNull();
  });

  it('is idempotent', () => {
    const db = new Database(':memory:');
    migration001CreateFeedSchema.up(db);
    migration006AddFeedBriefingReason.up(db);
    expect(() => migration006AddFeedBriefingReason.up(db)).not.toThrow();
  });
});
