import type http from 'node:http';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getWritableDb } from './db/connection.js';
import { idsMergedInto, resolveLinkedEntities } from './db/linked-entities.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './db/test-support.js';
import { chronicleWikiTopicsRoute, type WikiTopicRow } from './wiki-topics-route.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('wiki-topics-'));
  const db = getWritableDb();
  db.exec(`
    INSERT INTO entities (id, type, canonical_name, display_name) VALUES
      (41, 'person', '示例烘焙老师', '示例烘焙老师'),
      (42, 'person', '示例烘焙老师旧', '示例烘焙老师（旧）'),
      (43, 'person', '示例助教', '示例助教'),
      (44, 'occurrence', '示例烘焙课（2026-08-22）', '示例烘焙课（2026-08-22）'),
      (45, 'person', '示例同学', '示例同学');
    UPDATE entities SET merged_into = 41 WHERE id = 42;
    UPDATE entities SET merged_into = 42 WHERE id = 43;
    INSERT INTO fragments (id, raw_text, conversation_date) VALUES (91, '示例烘焙老师说先按一比一比一喂养', '2026-08-29');
    INSERT INTO statements (id, fragment_id, subject_id, kind, content, excerpt, said_at, holder_id, created_at, created_by, span_start, span_end)
      VALUES (91, 91, 41, 'happened', '示例烘焙老师建议先按一比一比一喂养', '示例烘焙老师说先按一比一比一喂养', '2026-08-29', 1, '2026-08-29', 'test', 0, 9),
             (92, 91, 44, 'happened', '烘焙课试做', '示例烘焙老师说先按一比一比一喂养', '2026-08-29', 1, '2026-08-29', 'test', 0, 9),
             (93, 91, 41, 'view', '示例同学认为发酵过头了', '示例烘焙老师说先按一比一比一喂养', '2026-08-29', 45, '2026-08-29', 'test', 0, 9);
    UPDATE statements SET retracted_at = '2026-08-30' WHERE id = 92;
  `);
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

describe('what a topic page linked to Chronicle stands for now', () => {
  it('follows merges, marks an entity with only retracted statements, and answers nothing for a missing id', () => {
    const answers = resolveLinkedEntities([43, 41, 44, 99]);
    expect(answers.get(43)).toEqual({ id: 41, type: 'person', displayName: '示例烘焙老师', live: true });
    expect(answers.get(41)).toEqual({ id: 41, type: 'person', displayName: '示例烘焙老师', live: true });
    expect(answers.get(44)).toMatchObject({ id: 44, type: 'occurrence', live: false });
    expect(answers.get(99)).toBeNull();
    expect(resolveLinkedEntities([45]).get(45)).toMatchObject({ id: 45, live: true });
    expect(idsMergedInto(41).sort()).toEqual([41, 42, 43]);
  });
});

describe('the topics an entity came up in', () => {
  async function get(route: ReturnType<typeof chronicleWikiTopicsRoute>, pathname: string) {
    let status = 0;
    let text = '';
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk: string) => {
        text = chunk;
      },
    } as unknown as http.ServerResponse;
    await route.handle('GET', pathname, { url: pathname } as http.IncomingMessage, res, {} as never);
    return { status, body: JSON.parse(text) as Record<string, any> };
  }

  it('asks the wiki for the entity and every id merged into it, and answers an empty list without the wiki', async () => {
    const asked: number[][] = [];
    const topic: WikiTopicRow = {
      pageId: 'pg_1',
      title: '天然酵种',
      note: '建议先按一比一比一喂养',
      updatedAt: '2026-08-29T00:00:00Z',
    };
    let wikiOn = true;
    const route = chronicleWikiTopicsRoute({
      topics: () =>
        wikiOn
          ? (ids) => {
              asked.push([...ids].sort());
              return [{ ...topic, entityId: 43 } as WikiTopicRow];
            }
          : null,
    });
    expect(await get(route, '/api/chronicle/wiki-topics/41')).toEqual({
      status: 200,
      body: { ok: true, payload: { topics: [topic] } },
    });
    expect(asked).toEqual([[41, 42, 43]]);
    wikiOn = false;
    expect((await get(route, '/api/chronicle/wiki-topics/41')).body).toEqual({ ok: true, payload: { topics: [] } });
    expect((await get(route, '/api/chronicle/wiki-topics/abc')).status).toBe(400);
  });
});
