import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openWikiDb } from './db.js';
import { NEIGHBORHOOD_MAX, pageMentions, pageNeighborhood, pageSidebar, talkCounts, wikiNetwork } from './network.js';

let db: Database.Database;

function page(id: string, title: string, status: 'active' | 'deleted' = 'active', updated = '2026-01-01T00:00:00Z') {
  db.prepare(
    `INSERT INTO pages (id, title, status, origin, created_at, updated_at) VALUES (?, ?, ?, 'agreed', ?, ?)`,
  ).run(id, title, status, updated, updated);
}

let changeNumber = 0;
function change(pageId: string, cause: string, at: string, summary: string, message: string | null) {
  changeNumber += 1;
  const ref =
    message === null
      ? '{}'
      : JSON.stringify({
          kind: 'agreed',
          agentGroupId: 'soul',
          sessionId: 'sess-1',
          messageId: message,
          text: 'ok',
          at,
        });
  db.prepare(
    `INSERT INTO changes (id, page_id, section_id, at, summary, cause, cause_ref) VALUES (?, ?, NULL, ?, ?, ?, ?)`,
  ).run(`chg_${changeNumber}`, pageId, at, summary, cause, ref);
}

function cite(id: string, pageId: string, kind: 'conversation' | 'library', locator: Record<string, unknown>) {
  db.prepare(
    `INSERT INTO citations (id, page_id, number, kind, title, locator, quoted, created_by, created_at)
     VALUES (?, ?, (SELECT COUNT(*) + 1 FROM citations WHERE page_id = ?), ?, 'invented', ?, '[]', 'soul', '2026-01-01')`,
  ).run(id, pageId, pageId, kind, JSON.stringify(locator));
}

function wrote(changeId: string, citationIds: string[]) {
  const content = JSON.stringify([{ t: 'Invented sentence.' }, ...citationIds.map((c) => ({ c }))]);
  db.prepare('INSERT INTO block_versions (block_id, version, content, change_id) VALUES (?, 1, ?, ?)').run(
    `blk_${changeId}`,
    content,
    changeId,
  );
}

function relate(a: string, b: string, reason: string) {
  db.prepare('INSERT INTO related (page_id, related_page_id, reason) VALUES (?, ?, ?)').run(a, b, reason);
}

const resolver = {
  topic: (group: string) => `topic of ${group}`,
  stored: (location: { sessionId: string }) => location.sessionId !== 'sess-gone',
};

beforeEach(() => {
  db = openWikiDb(':memory:');
  changeNumber = 0;
});
afterEach(() => db.close());

describe('talk counts', () => {
  it('counts the user messages a page was written on, not the change records', () => {
    page('pg_a', 'Invented A');
    change('pg_a', 'create', '2026-01-01T10:00:00Z', 'Invented A', 'm1');
    change('pg_a', 'discussion', '2026-01-01T10:01:00Z', 'lead', 'm1');
    change('pg_a', 'discussion', '2026-01-01T10:02:00Z', 'mechanism', 'm1');
    change('pg_a', 'discussion', '2026-01-03T09:00:00Z', 'limits', 'm2');
    change('pg_a', 'hand-edit', '2026-01-04T09:00:00Z', 'wording', 'm3');
    expect(talkCounts(db).get('pg_a')).toBe(2);
  });

  it('counts a record without a message on its own', () => {
    page('pg_a', 'Invented A');
    change('pg_a', 'discussion', '2026-01-01T10:00:00Z', 'one', null);
    change('pg_a', 'discussion', '2026-01-01T10:01:00Z', 'two', null);
    expect(talkCounts(db).get('pg_a')).toBe(2);
  });
});

describe('network', () => {
  it('draws one line for two pages that registered each other and leaves out deleted pages', () => {
    page('pg_a', 'Invented A');
    page('pg_b', 'Invented B');
    page('pg_c', 'Invented C', 'deleted');
    page('pg_d', 'Invented D');
    relate('pg_a', 'pg_b', 'A to B');
    relate('pg_b', 'pg_a', 'B to A');
    relate('pg_a', 'pg_c', 'A to deleted C');
    const network = wikiNetwork(db);
    expect(network.pages.map((p) => p.id).sort()).toEqual(['pg_a', 'pg_b', 'pg_d']);
    expect(network.links).toEqual([{ a: 'pg_a', b: 'pg_b', reason: 'A to B' }]);
  });
});

describe('mentions', () => {
  it('lists each talk newest first with what it wrote and where the conversation opens', () => {
    page('pg_a', 'Invented A');
    change('pg_a', 'create', '2026-01-01T10:00:00Z', 'Invented A', 'm1');
    change('pg_a', 'discussion', '2026-01-01T10:01:00Z', 'wrote the lead', 'm1');
    change('pg_a', 'discussion', '2026-01-02T10:00:00Z', 'added limits', 'm2');
    const mentions = pageMentions(db, 'pg_a', resolver);
    expect(mentions).toEqual([
      {
        at: '2026-01-02T10:00:00Z',
        channels: ['topic of soul'],
        books: [],
        summaries: ['added limits'],
        conversation: { sessionId: 'sess-1', messageId: 'm2' },
      },
      {
        at: '2026-01-01T10:00:00Z',
        channels: ['topic of soul'],
        books: [],
        summaries: ['wrote the lead'],
        conversation: { sessionId: 'sess-1', messageId: 'm1' },
      },
    ]);
    expect(pageSidebar(db, 'pg_a', resolver).talked).toBe(2);
  });

  it('names the channel of the cited conversation and links to it, then the cited magazine', () => {
    page('pg_a', 'Invented A');
    change('pg_a', 'create', '2026-01-01T10:00:00Z', 'Invented A', 'm1');
    change('pg_a', 'discussion', '2026-01-01T10:01:00Z', 'wrote the lead', 'm1');
    change('pg_a', 'discussion', '2026-01-01T10:02:00Z', 'wrote the evidence', 'm1');
    cite('cit_lib', 'pg_a', 'library', { path: 'mag/a.html', bookTitle: '《Invented Magazine》11 月刊' });
    cite('cit_read', 'pg_a', 'conversation', {
      agentGroupId: 'reading',
      sessionId: 'sess-read',
      anchorMessageId: 'msg-in-7',
      topic: 'old name',
    });
    cite('cit_qa', 'pg_a', 'conversation', { agentGroupId: 'qa', sessionId: 'sess-gone', anchorMessageId: 'x' });
    wrote('chg_2', ['cit_lib']);
    wrote('chg_3', ['cit_read', 'cit_qa', 'cit_lib']);
    const [mention] = pageMentions(db, 'pg_a', resolver);
    expect(mention).toMatchObject({
      channels: ['topic of reading', 'topic of qa'],
      books: ['《Invented Magazine》11 月刊'],
      conversation: { sessionId: 'sess-read', messageId: 'msg-in-7' },
    });
  });

  it('names only the magazine when the writes cite only library paragraphs, with no conversation link', () => {
    page('pg_a', 'Invented A');
    change('pg_a', 'discussion', '2026-01-01T10:01:00Z', 'wrote the lead', 'm1');
    cite('cit_lib', 'pg_a', 'library', { path: 'mag/a.html', book: 'MAG_2026-11', bookTitle: '《Invented Magazine》' });
    wrote('chg_1', ['cit_lib']);
    const [mention] = pageMentions(db, 'pg_a', resolver);
    expect(mention).toMatchObject({ channels: [], books: ['《Invented Magazine》'], conversation: null });
  });

  it('falls back to the agreeing message when the writes cite neither a conversation nor a book', () => {
    page('pg_a', 'Invented A');
    change('pg_a', 'discussion', '2026-01-01T10:01:00Z', 'wrote the lead', 'm1');
    cite('cit_none', 'pg_a', 'conversation', {});
    db.prepare(`UPDATE citations SET kind = 'unsourced' WHERE id = 'cit_none'`).run();
    wrote('chg_1', ['cit_none']);
    const [mention] = pageMentions(db, 'pg_a', resolver);
    expect(mention).toMatchObject({
      channels: ['topic of soul'],
      books: [],
      conversation: { sessionId: 'sess-1', messageId: 'm1' },
    });
  });

  it('gives no conversation link once the session is gone', () => {
    page('pg_a', 'Invented A');
    change('pg_a', 'create', '2026-01-01T10:00:00Z', 'Invented A', 'm1');
    const [mention] = pageMentions(db, 'pg_a', { ...resolver, stored: () => false });
    expect(mention).toMatchObject({ summaries: ['Invented A'], conversation: null });
  });
});

describe('backfilled talks', () => {
  function backfillChange(id: string, pageId: string, sectionId: string | null, summary: string) {
    db.prepare(
      `INSERT INTO changes (id, page_id, section_id, at, summary, cause, cause_ref)
       VALUES (?, ?, ?, '2026-11-18T03:00:00Z', ?, 'backfill', ?)`,
    ).run(
      id,
      pageId,
      sectionId,
      summary,
      JSON.stringify({
        kind: 'backfill',
        agentGroupId: 'reading',
        sessionId: 'sess-read',
        messageId: 'msg-first',
        text: 'Backfill',
        at: '2026-11-02T01:00:00Z',
        taskId: 'wiki-backfill-invented',
      }),
    );
  }

  function ledger(epoch: number) {
    db.prepare(
      `INSERT INTO backfill_segments (segment_key, agent_group_id, session_id, epoch, turn_from, turn_to,
         first_message_id, discussed_at, status, trigger, queued_at)
       VALUES (?, 'reading', 'sess-read', ?, 0, 40, 'msg-first', '2026-11-02T01:00:00Z', 'done', 'manual', '2026-11-18')`,
    ).run(`sess-read:${epoch}`, epoch);
  }

  function talkCitation(id: string, at: string, anchor: string, epoch = 2, sessionId = 'sess-read') {
    cite(id, 'pg_a', 'conversation', { agentGroupId: 'reading', sessionId, epoch, anchorMessageId: anchor, at });
  }

  function question(id: string, text: string, citationIds: string[], origin = 'backfill') {
    db.prepare(
      `INSERT INTO questions (id, page_id, asked_on, question, answered, citation_ids, origin, created_at)
       VALUES (?, 'pg_a', '2026-11-14', ?, 1, ?, ?, '2026-11-18T03:00:00Z')`,
    ).run(id, text, JSON.stringify(citationIds), origin);
  }

  beforeEach(() => {
    page('pg_a', 'Invented A');
    backfillChange('chg_b1', 'pg_a', null, 'Invented A');
    backfillChange('chg_b2', 'pg_a', 'sec_1', 'wrote the definition');
    cite('cit_lib', 'pg_a', 'library', { path: 'mag/a.html', bookTitle: '《Invented Magazine》11 月刊' });
    wrote('chg_b2', ['cit_lib']);
    ledger(2);
  });

  it('dates the talk by the earliest turn its questions cite, names the channel and opens that turn', () => {
    talkCitation('cit_q1', '2026-11-14T09:30:00Z', 'msg-q1');
    talkCitation('cit_q2', '2026-11-14T09:10:00Z', 'msg-q2');
    question('q_1', 'Invented question one?', ['cit_q1', 'cit_lib']);
    question('q_2', 'Invented question two?', ['cit_q2']);
    expect(pageMentions(db, 'pg_a', resolver)).toEqual([
      {
        at: '2026-11-14T09:10:00Z',
        channels: ['topic of reading'],
        books: ['《Invented Magazine》11 月刊'],
        summaries: ['Invented question one?', 'Invented question two?'],
        conversation: { sessionId: 'sess-read', messageId: 'msg-q2' },
      },
    ]);
  });

  it('counts conversation citations of the written text toward the date as well', () => {
    talkCitation('cit_body', '2026-11-10T07:00:00Z', 'msg-body');
    wrote('chg_b1', ['cit_body']);
    talkCitation('cit_q1', '2026-11-14T09:30:00Z', 'msg-q1');
    question('q_1', 'Invented question one?', ['cit_q1']);
    const [mention] = pageMentions(db, 'pg_a', resolver);
    expect(mention).toMatchObject({
      at: '2026-11-10T07:00:00Z',
      summaries: ['Invented question one?'],
      conversation: { sessionId: 'sess-read', messageId: 'msg-body' },
    });
  });

  it('falls back to the start of the discussion without a conversation citation, and shows no task notes', () => {
    question('q_1', 'Invented question cited to the article?', ['cit_lib']);
    expect(pageMentions(db, 'pg_a', resolver)).toEqual([
      {
        at: '2026-11-02T01:00:00Z',
        channels: [],
        books: ['《Invented Magazine》11 月刊'],
        summaries: [],
        conversation: null,
      },
    ]);
  });

  it('leaves out questions asked in another segment or outside a backfill', () => {
    talkCitation('cit_other', '2026-10-01T09:00:00Z', 'msg-other', 1);
    talkCitation('cit_chat', '2026-11-15T09:00:00Z', 'msg-chat');
    question('q_other', 'Invented earlier question?', ['cit_other']);
    question('q_chat', 'Invented chat question?', ['cit_chat'], 'discussion');
    const [mention] = pageMentions(db, 'pg_a', resolver);
    expect(mention).toMatchObject({ at: '2026-11-02T01:00:00Z', summaries: [], conversation: null });
  });

  it('leaves talks written in a chat as they were', () => {
    talkCitation('cit_q1', '2026-11-14T09:30:00Z', 'msg-q1');
    question('q_1', 'Invented question one?', ['cit_q1']);
    change('pg_a', 'discussion', '2026-11-16T10:00:00Z', 'added limits', 'm9');
    const mentions = pageMentions(db, 'pg_a', resolver);
    expect(mentions[0]).toEqual({
      at: '2026-11-16T10:00:00Z',
      channels: ['topic of soul'],
      books: [],
      summaries: ['added limits'],
      conversation: { sessionId: 'sess-1', messageId: 'm9' },
    });
    expect(mentions[1]).toMatchObject({ at: '2026-11-14T09:30:00Z', summaries: ['Invented question one?'] });
  });
});

describe('neighborhood', () => {
  it('puts direct neighbours first with this page’s own reason, then pages two steps away', () => {
    page('pg_a', 'Invented A');
    page('pg_b', 'Invented B');
    page('pg_c', 'Invented C');
    page('pg_d', 'Invented D');
    relate('pg_a', 'pg_b', 'A gives B');
    relate('pg_b', 'pg_a', 'B gives A');
    relate('pg_c', 'pg_a', 'C gives A');
    relate('pg_b', 'pg_d', 'B gives D');
    change('pg_c', 'create', '2026-01-01T10:00:00Z', 'Invented C', 'm1');
    expect(pageNeighborhood(db, 'pg_a')).toEqual([
      { pageId: 'pg_c', title: 'Invented C', talked: 1, level: 1, via: null, reason: 'C gives A' },
      { pageId: 'pg_b', title: 'Invented B', talked: 0, level: 1, via: null, reason: 'A gives B' },
      { pageId: 'pg_d', title: 'Invented D', talked: 0, level: 2, via: 'pg_b', reason: 'B gives D' },
    ]);
  });

  it('stops at ten points including the page itself', () => {
    page('pg_center', 'Center');
    for (let i = 0; i < 6; i += 1) {
      page(`pg_n${i}`, `Near ${i}`);
      relate('pg_center', `pg_n${i}`, `near ${i}`);
      page(`pg_f${i}`, `Far ${i}`);
      relate(`pg_n${i}`, `pg_f${i}`, `far ${i}`);
    }
    const nodes = pageNeighborhood(db, 'pg_center');
    expect(nodes).toHaveLength(NEIGHBORHOOD_MAX - 1);
    expect(nodes.filter((node) => node.level === 1)).toHaveLength(6);
    expect(nodes.filter((node) => node.level === 2)).toHaveLength(3);
  });

  it('is empty for a page with no related topics', () => {
    page('pg_a', 'Invented A');
    page('pg_b', 'Invented B');
    expect(pageNeighborhood(db, 'pg_a')).toEqual([]);
  });
});
