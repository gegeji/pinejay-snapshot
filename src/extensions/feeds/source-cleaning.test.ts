import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { cleanFeedSource } from './source-cleaning.js';
import { applyMigrations } from './migrations/index.js';
import { insertSource, upsertItems, selectPending, insertScore } from './queries.js';
import { readFeedItemText } from './briefing-lookup.js';

describe('saved feed source preparation', () => {
  it('does not claim complete evidence for the existing transcript truncation marker', () => {
    expect(
      cleanFeedSource('Evidence. '.repeat(100) + '[transcript truncated at 50000 chars]', 'Interview').fragments[0]
        .evidence_complete,
    ).toBe(false);
  });
  it('removes long style furniture before limiting the actual article', () => {
    const source = `<style type="text/css">.article-content{font-size:16px;line-height:1.8}${'.unused{color:red}'.repeat(5000)}</style><div class="article-content"><p>科学正文完整保留。</p><a href="https://example.org/paper">研究论文</a></div>`;
    const result = cleanFeedSource(source, 'Science news', 500);
    expect(result.text).toContain('科学正文完整保留。');
    expect(result.text).toContain('https://example.org/paper');
    expect(result.text).not.toContain('color:red');
    expect(result.truncated).toBe(false);
  });
  it('recognizes the Science newsletter table headings rather than mistaking it for one article', () => {
    const heading = (title: string) =>
      `<td align="left" class="em_f24 em_txt_white" style="font: 28px/36px Roboto,Arial,sans-serif; color:#262626; font-weight:600; padding-top:10px;" valign="middle">${title}</td>`;
    const body = `<style>@import url('https://fonts.googleapis.com/css2?family=PT+Serif');</style><p>Today in Science and science: catch up on the latest science news</p><table><tr>${heading('Really cool colors')}</tr><tr><td>${'证据正文。'.repeat(120)}</td></tr><tr>${heading('Sail away, sail away, sail away')}</tr><tr><td>${'独立事件证据。'.repeat(100)}</td></tr></table>`;
    const cleaned = cleanFeedSource(body, 'The sound of quantum mechanics');
    expect(cleaned.fragments).toHaveLength(2);
    expect(cleaned.fragments[0].text).not.toContain('Sail away');
    expect(cleaned.fragments[1].title).toContain('Sail away');
    expect(cleaned.text).not.toContain('@import');
  });
  it('gives independently selectable fragments separate identities and retains the full source', () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    const source = insertSource(db, {
      kind: 'rss',
      identifier: 'https://example.org/rss',
      display_name: 'Science',
      category: 'science',
      enabled: true,
    });
    const body = `<h2>宇宙观测</h2><p>${'观测结果与证据。'.repeat(1800)}</p><h2>生命研究</h2><p>${'生命研究证据。'.repeat(100)}</p>`;
    upsertItems(db, source, [
      { external_id: 'roundup', title: 'Science 简报', body, fetched_at: new Date().toISOString() },
    ]);
    const pending = selectPending(db, 10);
    expect(pending).toHaveLength(2);
    expect(pending[0].id).not.toBe(pending[1].id);
    insertScore(db, { item_id: pending[0].id, score: 8, in_pool: true, model_used: 'test', tier: 1 });
    db.prepare("UPDATE feed_items SET status='briefed' WHERE id=?").run(pending[0].id);
    expect(selectPending(db, 10).map((item) => item.id)).toEqual([pending[1].id]);
    const root = db.prepare('SELECT item_id FROM feed_source_documents').get() as { item_id: number };
    const first = readFeedItemText(db, root.item_id)!;
    expect(first.next_offset).not.toBeNull();
    const rest = readFeedItemText(db, root.item_id, first.next_offset!)!;
    expect(first.text + rest.text).toContain('生命研究');
    db.close();
  });
});
