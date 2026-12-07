import { describe, expect, it } from 'bun:test';

import {
  chronicleQuery,
  chronicleToolsForEnv,
  chronicleWrite,
  formatChronicleQueryFailure,
  normalizeChronicleArgv,
  normalizeChronicleWriteArgv,
  renderChroniclePayload,
} from './chronicle.js';
import { resultText } from './test-helpers.js';

describe('chronicle tool availability', () => {
  it('offers the tools only when the Host injected the Chronicle bridge address', () => {
    expect(chronicleToolsForEnv({})).toEqual([]);
    expect(
      chronicleToolsForEnv({ NANOCLAW_HOST_CHRONICLE_URL: 'http://gw:3001/chronicle' }).map((t) => t.tool.name),
    ).toEqual(['chronicle_query', 'chronicle_write']);
  });
});

describe('named-field write input', () => {
  it('forwards named fields untouched and refuses mixing them with argv', async () => {
    const fields = { title: '中秋家宴', date: '2026-09-25', statement_ids: [1, 2], reason: '原文提到' };
    expect(normalizeChronicleWriteArgv({ op: 'add-occurrence', fields })).toEqual({ fields });
    expect(normalizeChronicleWriteArgv({ op: 'add-occurrence', fields, argv: [] })).toEqual({ fields });
    for (const args of [
      { op: 'add-occurrence', fields, argv: ['x'] },
      { op: 'add-occurrence', fields: ['x'] },
      { op: 'add-occurrence', fields: 'title=x' },
      { op: 'add-occurrence', fields: null },
    ]) {
      expect((await chronicleWrite.handler(args)).isError).toBe(true);
    }
  });

  it('posts named fields to the host write route', async () => {
    let body: unknown = null;
    const host = Bun.serve({
      port: 0,
      async fetch(req) {
        body = await req.json();
        return Response.json({ ok: true, stdout: 'Occurrence added: x (id=1)' });
      },
    });
    const previous = process.env.NANOCLAW_HOST_CHRONICLE_URL;
    process.env.NANOCLAW_HOST_CHRONICLE_URL = `http://127.0.0.1:${host.port}`;
    try {
      const fields = { title: 'x', date: '2026-09-25', statement_ids: [1], reason: 'r' };
      const result = await chronicleWrite.handler({ op: 'add-occurrence', fields, actor: '编纂官' });
      expect(result.isError).toBeFalsy();
      expect(body).toEqual({ op: 'add-occurrence', fields, actor: '编纂官' });
    } finally {
      if (previous === undefined) delete process.env.NANOCLAW_HOST_CHRONICLE_URL;
      else process.env.NANOCLAW_HOST_CHRONICLE_URL = previous;
      host.stop(true);
    }
  });
});

describe('renderChroniclePayload', () => {
  it('renders a single {columns, rows} table aligned', () => {
    const out = renderChroniclePayload({
      columns: ['id', 'title'],
      rows: [
        { id: 1, title: '槟城之旅' },
        { id: 49, title: 'x' },
      ],
    });
    expect(out).toContain('id');
    expect(out).toContain('title');
    expect(out).toContain('槟城之旅');
    expect(out.split('\n')[1]).toMatch(/-+/);
  });

  it('keeps a cell with line breaks on its own row', () => {
    const out = renderChroniclePayload({
      columns: ['fragment_ids', 'text_preview'],
      rows: [
        { fragment_ids: '1,2', text_preview: '第一段\n\n第二段\r\n第三段' },
        { fragment_ids: '3', text_preview: '单行' },
      ],
    });
    const lines = out.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[2]).toContain('第一段↵↵第二段↵第三段');
    expect(lines[3].startsWith('3 ')).toBe(true);
  });

  it('renders multi-section payloads with === headings ===', () => {
    const out = renderChroniclePayload({
      sections: [
        { heading: 'Entity', table: { columns: ['name'], rows: [{ name: '张三' }] } },
        { heading: 'Events', table: { columns: ['id'], rows: [{ id: 7 }] } },
      ],
    });
    expect(out).toContain('=== Entity ===');
    expect(out).toContain('=== Events ===');
    expect(out).toContain('张三');
  });

  it('handles empty results without throwing', () => {
    expect(renderChroniclePayload({ sections: [] })).toBe('(no results)');
    expect(renderChroniclePayload({ columns: ['id'], rows: [] })).toBe('(no results)');
  });

  it('falls back to JSON for shapes that are neither table nor sections', () => {
    const out = renderChroniclePayload({ weird: true });
    expect(out).toContain('weird');
  });
});

describe('chronicle_query / chronicle_write argv validation', () => {
  it('accepts a JSON-encoded string array without coercing its elements', () => {
    expect(normalizeChronicleArgv('["4745","upheld","依据"]')).toEqual(['4745', 'upheld', '依据']);
  });

  it('keeps a native string array unchanged', () => {
    expect(normalizeChronicleArgv(['--since', '2026-05-01'])).toEqual(['--since', '2026-05-01']);
  });

  it('rejects a stringified argv on the query path', async () => {
    const result = await chronicleQuery.handler({
      op: 'list-statements',
      argv: '--since 2026-05-01 --until 2026-05-31',
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid arguments for chronicle_query: argv');
  });

  it('rejects an argv array containing a non-string element on the query path', async () => {
    const result = await chronicleQuery.handler({ op: 'list-statements', argv: ['--since', 2026] });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid arguments for chronicle_query: argv.1');
  });

  it('rejects a JSON-encoded argv array containing a non-string element', () => {
    expect(normalizeChronicleArgv('["--since",2026]')).toBeNull();
  });

  it('rejects a malformed argv on the write path', async () => {
    const result = await chronicleWrite.handler({ op: 'add-statements', argv: 'not an array' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid arguments for chronicle_write: argv');
  });

  it('repairs a stringified argv from the tool call before validation and writes the recovered slots', async () => {
    let received: Record<string, unknown> | undefined;
    const host = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        received = (await request.json()) as Record<string, unknown>;
        return Response.json({ ok: true, stdout: 'applied' });
      },
    });
    const previous = process.env.NANOCLAW_HOST_CHRONICLE_URL;
    process.env.NANOCLAW_HOST_CHRONICLE_URL = `http://127.0.0.1:${host.port}`;
    try {
      const result = await chronicleWrite.handler({
        op: 'resolve-clarification-request',
        argv: '["5846", "dismissed", "原文说\\"脚本\\""]',
      });
      expect(result.isError).toBeUndefined();
      expect(received?.argv).toEqual(['5846', 'dismissed', '原文说"脚本"']);
    } finally {
      if (previous === undefined) delete process.env.NANOCLAW_HOST_CHRONICLE_URL;
      else process.env.NANOCLAW_HOST_CHRONICLE_URL = previous;
      host.stop(true);
    }
  });

  it('reads fields sent as the JSON text of an object as that object, so propose-check-view passes on the first call', async () => {
    let received: Record<string, unknown> | undefined;
    const host = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        received = (await request.json()) as Record<string, unknown>;
        return Response.json({ ok: true, stdout: 'ready' });
      },
    });
    const previous = process.env.NANOCLAW_HOST_CHRONICLE_URL;
    process.env.NANOCLAW_HOST_CHRONICLE_URL = `http://127.0.0.1:${host.port}`;
    try {
      const fields = { request_id: 7, view: { blocks: [{ kind: 'question', text: '这人是谁？' }] } };
      const result = await chronicleWrite.handler({ op: 'propose-check-view', fields: JSON.stringify(fields) });
      expect(result.isError).toBeUndefined();
      expect(received?.fields).toEqual(fields);
    } finally {
      if (previous === undefined) delete process.env.NANOCLAW_HOST_CHRONICLE_URL;
      else process.env.NANOCLAW_HOST_CHRONICLE_URL = previous;
      host.stop(true);
    }
  });

  it('still rejects fields text that does not spell an object', async () => {
    const result = await chronicleWrite.handler({ op: 'propose-check-view', fields: '[1,2]' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid arguments for chronicle_write: fields');
  });
});

describe('chronicle_query recovery guidance', () => {
  it('adds the live-schema instruction without moving the structured error code away from the suffix', () => {
    const text = formatChronicleQueryFailure('query-sql', 'no such column: date', 'CHRONICLE_INTERNAL_ERROR');
    expect(text).toContain('chronicle_query(op="schema")');
    expect(text).toMatch(/\(CHRONICLE_INTERNAL_ERROR\)$/);
  });

  it('does not add schema guidance to a non-SQL failure', () => {
    const text = formatChronicleQueryFailure('view-profile', 'backend unavailable', 'CHRONICLE_INTERNAL_ERROR');
    expect(text).not.toContain('op="schema"');
    expect(text).toMatch(/\(CHRONICLE_INTERNAL_ERROR\)$/);
  });
});
