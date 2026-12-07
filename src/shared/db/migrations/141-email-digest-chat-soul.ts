import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const EMAIL_DIGEST_CHANNEL_ID = 'email-digest';
const DIGEST_WRITER_GROUP_ID = 'feed_intel';
const SOUL_GROUP_ID = 'soul_agent';

export const migration141HandEmailDigestChannelToSoul: Migration = {
  version: 141,
  name: 'email-digest-chat-soul',
  up(db: Database.Database) {
    const handed = db
      .prepare(
        `UPDATE logical_channels SET agent_group_id = ?
          WHERE id = ? AND agent_group_id = ? AND EXISTS (SELECT 1 FROM agent_groups WHERE id = ?)`,
      )
      .run(SOUL_GROUP_ID, EMAIL_DIGEST_CHANNEL_ID, DIGEST_WRITER_GROUP_ID, SOUL_GROUP_ID);
    if (handed.changes === 0) return;
    db.prepare(
      `UPDATE sessions SET status = 'closed'
        WHERE agent_group_id = ? AND logical_channel_id = ? AND status = 'active'`,
    ).run(DIGEST_WRITER_GROUP_ID, EMAIL_DIGEST_CHANNEL_ID);
  },
};
