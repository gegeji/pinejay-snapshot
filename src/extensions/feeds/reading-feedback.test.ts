import Database from 'better-sqlite3';
import { describe, it, expect } from 'vitest';
import { applyMigrations } from './migrations/index.js';
import { applyFeedReadingControl, addFeedReadingControls, activeFeedPreferences } from './reading-feedback.js';
import { applyEmailReadingControl, emailReminderChoice } from '../email/reading-reminders.js';
import { initialReadingPosition, renderReading, type ReadingDocument } from '../../shared/util/reading-navigation.js';
const document: ReadingDocument = {
  id: 'frd_test',
  title: '日报',
  overview: '正文',
  items: [
    {
      id: '1',
      ordinal: 1,
      title: '文章',
      body: '完整内容',
      sourceIds: [1],
      metadata: {
        topic: 'science',
        source: '9',
        sourceLabel: '科学来源',
        sender: 'team@example.org',
        category: 'research',
      },
    },
  ],
};
describe('explicit reversible reader preferences', () => {
  it('keeps business callbacks bound to the displayed item despite another reader changing position', () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    const two = {
      ...document,
      items: [document.items[0], { ...document.items[0], id: '2', ordinal: 2, sourceIds: [2] }],
    };
    applyFeedReadingControl(db, two, { ...initialReadingPosition(), item: 1 }, 'telegram:1', 'evaluated', 0);
    expect(db.prepare('SELECT ordinal FROM feed_article_evaluations').all()).toEqual([{ ordinal: 1 }]);
    db.close();
  });
  it('separates article evaluation from persistent source preference and supports replacement and undo', () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    let position = { ...initialReadingPosition(), view: 'detail' as const };
    position = applyFeedReadingControl(db, document, position, 'telegram:1', 'evaluated', 1) as typeof position;
    expect(activeFeedPreferences(db)).toEqual([]);
    position = applyFeedReadingControl(db, document, position, 'telegram:1', 'sourcechoice', 2) as typeof position;
    expect(activeFeedPreferences(db)[0]).toMatchObject({ scope: 'source', object: '9', choice: 'stop' });
    position = applyFeedReadingControl(db, document, position, 'telegram:1', 'sourcechoice', 0) as typeof position;
    expect(activeFeedPreferences(db)).toHaveLength(1);
    expect(activeFeedPreferences(db)[0].choice).toBe('more');
    const rendered = renderReading(document, position);
    addFeedReadingControls(db, document, position, 'telegram:1', rendered);
    expect(rendered.text).toContain('科学来源');
    expect(rendered.keyboard.flat().map((b) => b.text)).toContain('更少');
    applyFeedReadingControl(db, document, position, 'telegram:1', 'preferenceundo', 0);
    expect(activeFeedPreferences(db)).toEqual([]);
    db.close();
  });
  it('makes sender reminder changes effective immediately and undo removes the active rule', () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    let position = applyEmailReadingControl(db, document, initialReadingPosition(), 'telegram:1', 'senderchoice', 1);
    expect(emailReminderChoice(db, 'TEAM@example.org')).toBe('digest');
    position = applyEmailReadingControl(db, document, position, 'telegram:1', 'senderchoice', 0);
    expect(emailReminderChoice(db, 'team@example.org')).toBe('urgent');
    applyEmailReadingControl(db, document, position, 'telegram:1', 'reminderundo', 0);
    expect(emailReminderChoice(db, 'team@example.org')).toBeNull();
    db.close();
  });
});
