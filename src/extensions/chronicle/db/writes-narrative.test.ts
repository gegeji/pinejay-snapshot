import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { getWritableDb } from './connection.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { addFragment, NARRATIVE_OPS } from './writes-narrative.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('writes-narrative-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

function lastAudit(
  table: string,
  rowId: string,
): { actor: string; action: string; reason: string | null; new_values: string | null } | undefined {
  const db = getWritableDb();
  return db
    .prepare(
      `SELECT actor, action, reason, new_values FROM audit_log WHERE table_name = ? AND row_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(table, rowId) as
    { actor: string; action: string; reason: string | null; new_values: string | null } | undefined;
}

describe('addFragment', () => {
  it('inserts a fragment with defaults and writes one audit row', () => {
    const r = addFragment({ rawText: 'hello world' }, '编纂官');
    expect(r.id).toBeGreaterThan(0);
    expect(r.stubSourceDocumentId).toBeUndefined();
    expect(r.message).toContain(`Fragment added (id=${r.id}, source_flags=self)`);

    const db = getWritableDb();
    const frag = db.prepare(`SELECT * FROM fragments WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(frag.raw_text).toBe('hello world');
    expect(frag.is_self).toBe(1);
    expect(frag.is_hearsay).toBe(0);
    expect(frag.is_archival).toBe(0);
    expect(frag.is_ai_generated).toBe(0);
    expect(frag.source_message_ids).toBeNull();
    expect(typeof frag.conversation_date).toBe('string');
    expect(frag.conversation_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const audit = lastAudit('fragments', String(r.id));
    expect(audit).toBeDefined();
    expect(audit?.actor).toBe('编纂官');
    expect(audit?.action).toBe('INSERT');
    expect(audit?.reason).toBe('add-fragment');
    const parsed = JSON.parse(audit?.new_values ?? '{}');
    expect(parsed.id).toBe(r.id);
    expect(parsed.raw_text).toBe('hello world');
  });

  it('persists explicit source_message_ids and conversation_date', () => {
    const r = addFragment(
      {
        rawText: 'archival snippet',
        sourceMessageIds: '["msg-123","msg-124"]',
        conversationDate: '2024-01-15',
        isHearsay: true,
      },
      'test-actor',
    );
    const db = getWritableDb();
    const frag = db.prepare(`SELECT * FROM fragments WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(frag.source_message_ids).toBe('["msg-123","msg-124"]');
    expect(frag.conversation_date).toBe('2024-01-15');
    expect(frag.is_hearsay).toBe(1);
    expect(frag.is_self).toBe(0);
  });

  it('a fragment can carry more than one true flag at once (mixed self+hearsay content)', () => {
    const r = addFragment(
      { rawText: '我今天很累。妈妈说四姨当年学计算机的事。', isSelf: true, isHearsay: true },
      'actor',
    );
    const db = getWritableDb();
    const frag = db.prepare(`SELECT * FROM fragments WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(frag.is_self).toBe(1);
    expect(frag.is_hearsay).toBe(1);
    expect(frag.is_archival).toBe(0);
  });

  it('archival flag auto-creates a source_documents stub with its own audit row', () => {
    const r = addFragment({ rawText: 'old letter from 1985', isArchival: true }, 'archivist');
    expect(r.stubSourceDocumentId).toBeDefined();
    expect(r.message).toContain('Auto-created stub source_document');

    const db = getWritableDb();
    const doc = db.prepare(`SELECT * FROM source_documents WHERE id = ?`).get(r.stubSourceDocumentId!) as Record<
      string,
      unknown
    >;
    expect(doc.document_type).toBe('other');
    expect(doc.raw_content).toBe('old letter from 1985');
    expect(doc.source_fragment_id).toBe(r.id);

    const fragAudit = lastAudit('fragments', String(r.id));
    const docAudit = lastAudit('source_documents', String(r.stubSourceDocumentId));
    expect(fragAudit?.action).toBe('INSERT');
    expect(fragAudit?.reason).toBe('add-fragment');
    expect(docAudit?.action).toBe('INSERT');
    expect(docAudit?.reason).toBe(`auto-stub for archival fragment#${r.id}`);
    expect(docAudit?.actor).toBe('archivist');
  });

  it('rejects empty raw_text', () => {
    expect(() => addFragment({ rawText: '' }, 'actor')).toThrow(/raw_text required/);
  });

  it('archival stub still triggers when isArchival is true alongside other flags', () => {
    const r = addFragment(
      { rawText: 'pasted article, plus my own comment on it', isSelf: true, isArchival: true },
      'archivist',
    );
    expect(r.stubSourceDocumentId).toBeDefined();
    const db = getWritableDb();
    const frag = db.prepare(`SELECT * FROM fragments WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(frag.is_self).toBe(1);
    expect(frag.is_archival).toBe(1);
  });

  it('NARRATIVE_OPS add-fragment rejects a topic word in the source-flags slot', () => {
    for (const badToken of ['food', 'phd', 'social']) {
      expect(() => NARRATIVE_OPS['add-fragment']!(['some text', '', '', badToken], 'actor')).toThrow(/must be/);
    }
  });

  it('NARRATIVE_OPS add-fragment accepts a comma-separated multi-flag list', () => {
    const out = NARRATIVE_OPS['add-fragment']!(['mixed content', '', '', 'self,hearsay'], 'actor');
    expect(out.message).toContain('source_flags=self,hearsay');
  });
});

describe('NARRATIVE_OPS argv dispatch', () => {
  it('add-fragment with archival positional args produces a stub', () => {
    const out = NARRATIVE_OPS['add-fragment']!(['archive entry', '', '', 'archival'], 'argv-actor');
    expect(out.message).toContain('Auto-created stub source_document');
    const db = getWritableDb();
    const count = (db.prepare(`SELECT COUNT(*) AS c FROM source_documents`).get() as { c: number }).c;
    expect(count).toBe(1);
  });
});
