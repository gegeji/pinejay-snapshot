import type { FeedMigration } from './index.js';

const KEY = "lower(trim(message_id, '<> '))";

export const migration019SuppressDuplicateEmailsByMessageId: FeedMigration = {
  version: 19,
  name: 'email-message-key',
  up(db) {
    db.exec(`
      CREATE INDEX idx_email_items_message_key ON email_items(${KEY});

      UPDATE email_items
         SET starred = 1
       WHERE disposition IS NULL AND starred = 0 AND instr(message_id, '@') > 0
         AND EXISTS (SELECT 1 FROM email_items d
                      WHERE d.account != email_items.account AND d.id > email_items.id AND d.starred = 1
                        AND d.disposition IS NULL AND lower(trim(d.message_id, '<> ')) = lower(trim(email_items.message_id, '<> ')))
         AND NOT EXISTS (SELECT 1 FROM email_items k
                          WHERE k.account != email_items.account AND k.id < email_items.id
                            AND lower(trim(k.message_id, '<> ')) = lower(trim(email_items.message_id, '<> ')));
      UPDATE email_items
         SET importance = 'high'
       WHERE disposition IS NULL AND importance IS NOT 'high' AND instr(message_id, '@') > 0
         AND EXISTS (SELECT 1 FROM email_items d
                      WHERE d.account != email_items.account AND d.id > email_items.id AND d.importance = 'high'
                        AND d.disposition IS NULL AND lower(trim(d.message_id, '<> ')) = lower(trim(email_items.message_id, '<> ')))
         AND NOT EXISTS (SELECT 1 FROM email_items k
                          WHERE k.account != email_items.account AND k.id < email_items.id
                            AND lower(trim(k.message_id, '<> ')) = lower(trim(email_items.message_id, '<> ')));
      UPDATE email_items
         SET disposition = 'suppressed',
             disposition_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             disposition_reason = 'duplicate_message_id: kept email ' || (
               SELECT MIN(k.id) FROM email_items k
                WHERE k.account != email_items.account AND k.id < email_items.id
                  AND lower(trim(k.message_id, '<> ')) = lower(trim(email_items.message_id, '<> '))),
             disposition_actor = 'host:email-fetch'
       WHERE disposition IS NULL AND instr(message_id, '@') > 0
         AND EXISTS (SELECT 1 FROM email_items k
                      WHERE k.account != email_items.account AND k.id < email_items.id
                        AND lower(trim(k.message_id, '<> ')) = lower(trim(email_items.message_id, '<> ')));
    `);
  },
};
