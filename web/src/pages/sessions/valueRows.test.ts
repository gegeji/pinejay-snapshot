import { describe, expect, it } from 'vitest';

import { flattenValue, flattenWithIds, inlineResult, type FlattenOptions } from './valueRows';

const options: FlattenOptions = {
  label: (key) => key.replaceAll('_', ' '),
  enumText: (value) => (value === 'never' ? '不询问' : value === 'completed' ? '已完成' : null),
  boolText: (value) => (value ? '是' : '否'),
  time: (iso) => `local ${iso.slice(5, 16)}`,
  duration: (ms) => `${(ms / 1000).toFixed(1)} 秒`,
  chars: (n) => `${n} 字符`,
  fieldCount: (n) => `${n} 个字段`,
  param: (n) => `参数 ${n}`,
  ref: (kind, id) => `${kind} #${id}`,
  itemCount: (n) => `${n} 个`,
  durationLabel: '用时',
};

const texts = (value: unknown) => flattenValue(value, options).map((row) => [row.label, row.text]);

describe('field rules in order', () => {
  it('joins nested keys into one path and keeps scalar values', () => {
    const rows = flattenValue({ source: { model: 'synthetic-model', count: 420 }, summary: 'done' }, options);
    expect(rows.map((row) => [row.path, row.text])).toEqual([
      [['source', 'model'], 'synthetic-model'],
      [['source', 'count'], '420'],
      [['summary'], 'done'],
    ]);
  });

  it('parses JSON held in a string, and in every item of an array', () => {
    expect(texts({ payload: '{"case":"case-7","tags":["x","y"]}' })).toEqual([
      ['payload case', 'case-7'],
      ['payload tags', 'x、y'],
    ]);
    const rows = flattenValue({ argv: ['{"outcome":"completed","latency_ms":58200}', '["a","b"]'] }, options);
    expect(rows.map((row) => [row.label, row.text])).toEqual([
      ['outcome', '已完成'],
      ['用时', '58.2 秒'],
      ['参数 2', 'a、b'],
    ]);
  });

  it('names positional arguments and keeps their ids out of the rows', () => {
    const { rows, ids } = flattenWithIds(
      {
        op: 'merge-trace',
        argv: ['676b6af1-1393-4e5e-a562-471366447b43', '{"raw_payload":"' + 'x'.repeat(2500) + '"}'],
      },
      options,
    );
    expect(rows.map((row) => [row.label, row.text, row.kind])).toEqual([
      ['op', 'merge-trace', 'mono'],
      ['raw payload', '2500 字符', 'chars'],
    ]);
    expect(ids).toEqual(['676b6af1-1393-4e5e-a562-471366447b43']);
  });

  it('reads field names, then values: time, duration, address, internal ids, empty values', () => {
    const rows = flattenValue(
      {
        retry_count: 3,
        next_run_at: '2026-11-10T00:20:00Z',
        target_url: 'https://example.org/feed',
        request_id: 'req_01HV8Q2M4Z',
        notes: null,
        tags: [],
        blank: '',
      },
      options,
    );
    expect(rows.map((row) => [row.label, row.kind, row.text])).toEqual([
      ['retry count', 'text', '3'],
      ['next run at', 'time', 'local 11-10T00:20'],
      ['target url', 'link', 'example.org/feed'],
    ]);
    expect(rows[2].href).toBe('https://example.org/feed');
  });

  it('makes short value arrays tags, same-field object arrays a table, others a numbered list', () => {
    const rows = flattenValue(
      {
        names: ['a', 'b', 'c'],
        items: [
          { name: '晨报', state: 'ok', tries: 1 },
          { name: '周报', state: 'failed', tries: 3 },
        ],
        steps: [{ name: 'check', result: 'passed' }, { name: 'merge' }],
      },
      options,
    );
    expect(rows.map((row) => row.kind)).toEqual(['tags', 'table', 'list']);
    expect(rows[1].table).toMatchObject({
      columns: ['name', 'state', 'tries'],
      rows: [
        ['晨报', 'ok', '1'],
        ['周报', 'failed', '3'],
      ],
    });
    expect(rows[2].list).toEqual(['check passed', 'merge']);
  });

  it('caps a table at four columns', () => {
    const [row] = flattenValue(
      {
        rows: [
          { a: 1, b: 2, c: 3, d: 4, e: 5 },
          { a: 6, b: 7, c: 8, d: 9, e: 0 },
        ],
      },
      options,
    );
    expect(row.table?.columns).toHaveLength(4);
  });

  it('folds an object at the third level to its field count', () => {
    const [row] = flattenValue({ config: { limits: { daily: { max: 5, window: '24h', soft: true } } } }, options);
    expect(row.label).toBe('config limits');
    expect(row.kind).toBe('fields');
    expect(row.text).toBe('3 个字段');
    expect(row.fields?.rows.map((inner) => inner.label)).toEqual(['daily max', 'daily window', 'daily soft']);
  });

  it('lists an object with 12 fields and folds one with 13', () => {
    const make = (n: number) => ({ box: Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, i])) });
    expect(flattenValue(make(12), options)).toHaveLength(12);
    const folded = flattenValue(make(13), options);
    expect(folded).toHaveLength(1);
    expect(folded[0].text).toBe('13 个字段');
  });

  it('writes values over 2000 characters as a size', () => {
    const [row] = flattenValue({ note: 'x'.repeat(2001), html: '<p/>' }, options);
    expect(row.kind).toBe('chars');
    expect(row.text).toBe('2001 字符');
  });

  it('hides internal ids but keeps ids that read as numbers or words', () => {
    const { rows, ids } = flattenWithIds(
      {
        tool_use_id: 'toolu_01ABCDEFGH',
        sessionId: 'abc',
        parentUuid: 'x',
        requestId: 'req_12345678',
        shapeHash: 'f00',
        id: '0b9c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3',
        direction_id: 'direction_1235f9d645afb556',
        concept_id: 'supply-demand-equilibrium',
        case: { id: 68 },
        title: 'Visible',
      },
      options,
    );
    expect(rows.map((row) => row.label)).toEqual(['concept id', 'case id', 'title']);
    expect(ids).toHaveLength(7);
  });

  it('shows a translated enum value with the stored value kept beside it', () => {
    const [row] = flattenValue({ approval: 'never' }, options);
    expect(row.text).toBe('不询问');
    expect(row.raw).toBe('never');
  });

  it('puts a short result inline and leaves a long one for the body', () => {
    expect(inlineResult({ ok: true, flag: 'rf_1' }, options)).toEqual({ text: '是 rf_1', raw: null });
    expect(inlineResult({ a: '1', b: '2', c: '3' }, options)).toBeNull();
    expect(inlineResult('x'.repeat(80), options)).toBeNull();
    expect(inlineResult({ status: 'never' }, options)).toEqual({ text: '不询问', raw: 'never' });
  });

  it('turns numeric id fields into references, with a page only for kinds that have one', () => {
    const rows = flattenValue({ fragment_id: 3965, statement_id: '22942', message_id: 7 }, options);
    expect(rows.map((row) => [row.kind, row.text, row.to])).toEqual([
      ['ref', 'fragment #3965', '/m/chronicle/fragment/3965'],
      ['ref', 'statement #22942', undefined],
      ['ref', 'message #7', undefined],
    ]);
  });
});
