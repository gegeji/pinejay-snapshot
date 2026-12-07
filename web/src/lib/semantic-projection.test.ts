import i18next from 'i18next';
import { semanticCopyResources } from '../../../src/shared/i18n/semantic-copy';
import { renderMessage } from '../../../src/shared/i18n/render';
import { describe, expect, it } from 'vitest';

import { diffSemanticValues, projectSemanticValue, semanticFieldLabel } from './semantic-projection';

describe('projectSemanticValue', () => {
  it('formats ISO and Unix-second timestamps with an explicit time zone', () => {
    const iso = projectSemanticValue('2026-06-28T04:44:16.050Z', {
      path: ['timestamp'],
      locale: 'zh-CN',
      timeZone: 'Asia/Shanghai',
    });
    const unix = projectSemanticValue(1782621856, {
      path: ['started_at'],
      locale: 'zh-CN',
      timeZone: 'Asia/Shanghai',
    });
    expect(iso).toMatchObject({ kind: 'timestamp' });
    expect(iso.text).toContain('12:44:16');
    expect(unix).toMatchObject({ kind: 'timestamp' });
  });

  it('formats legacy SQLite UTC timestamps in the requested local zone', () => {
    const projected = projectSemanticValue('2026-07-16 14:55:07', {
      path: ['timestamp'],
      locale: 'zh-CN',
      timeZone: 'Asia/Shanghai',
    });
    expect(projected).toMatchObject({ kind: 'timestamp', raw: '2026-07-16 14:55:07' });
    expect(projected.text).toContain('22:55:07');
  });

  it('projects JSON strings as semantic records instead of serialized text', () => {
    const value = projectSemanticValue('{"timestamp":"2026-06-28T04:44:16.050Z","payload":{"ok":true}}', {
      timeZone: 'Asia/Shanghai',
    });
    expect(value.kind).toBe('record');
    if (value.kind !== 'record') throw new Error('expected record');
    expect(value.parsedFromString).toBe(true);
    expect(value.fields.find((field) => field.key === 'timestamp')?.value.kind).toBe('timestamp');
    expect(value.fields.find((field) => field.key === 'payload')?.value.kind).toBe('record');
  });

  it('formats runtime units and redaction sentinels', () => {
    expect(projectSemanticValue(665_510, { path: ['durationMs'] })).toMatchObject({
      kind: 'duration',
      text: '11.1 分钟',
    });
    expect(projectSemanticValue(1_048_576, { path: ['bytes'] })).toMatchObject({ kind: 'bytes', text: '1 MB' });
    expect(projectSemanticValue(258_400, { path: ['model_context_window'] })).toMatchObject({
      kind: 'number',
      text: expect.stringContaining('258,400 token'),
    });
    expect(projectSemanticValue(98_765, { path: ['time_to_first_token_ms'] })).toMatchObject({
      kind: 'duration',
      text: '1.6 分钟',
    });
    expect(projectSemanticValue('[redacted]')).toMatchObject({ kind: 'redacted', text: '已脱敏' });
    expect(projectSemanticValue('[depth-capped]')).toMatchObject({ kind: 'truncated' });
    expect(projectSemanticValue({ _redactError: true })).toMatchObject({
      kind: 'redacted',
      text: '脱敏过程失败，原始参数未记录',
    });
    const capped = projectSemanticValue({ _truncated: true, head: '{"query":"partial' });
    expect(capped).toMatchObject({ kind: 'record', text: '原始参数已截断' });
    if (capped.kind !== 'record') throw new Error('expected truncated record');
    expect(capped.fields.find((field) => field.key === 'head')?.value).toMatchObject({
      kind: 'code',
      text: '{"query":"partial',
    });
  });

  it('distinguishes explicit null from a missing value', () => {
    expect(projectSemanticValue(null)).toEqual({ kind: 'empty', text: '空值', explicit: true });
    expect(projectSemanticValue(undefined)).toEqual({ kind: 'empty', text: '未提供', explicit: false });
  });

  it('localizes common Widget parameters and gives draft input a lifecycle value', () => {
    expect(
      ['artifactKind', 'widgetId', 'title', 'description', 'html', 'isStreaming', 'theme', 'initialState'].map((key) =>
        semanticFieldLabel(key),
      ),
    ).toEqual(['可视化类型', 'Widget ID', '标题', '说明', 'HTML', '草稿输入', '主题', '初始状态']);
    expect(projectSemanticValue(true, { path: ['isStreaming'] })).toMatchObject({
      kind: 'boolean',
      text: '正在写入',
      raw: true,
    });
    expect(projectSemanticValue(false, { path: ['isStreaming'] })).toMatchObject({
      kind: 'boolean',
      text: '已结束',
      raw: false,
    });
    expect(projectSemanticValue(false, { path: ['enabled'] })).toMatchObject({ text: '否' });
  });

  it('projects HTML as display-formatted code without changing its raw value', () => {
    const html = '<div><strong>Route</strong><img src="data:image/png;base64,QUJDRA=="></div>';
    const projected = projectSemanticValue(html, { path: ['html'] });
    expect(projected).toMatchObject({ kind: 'code', raw: html });
    expect(projected.text).toContain('<div>\n<strong>Route</strong>\n<img');
    expect(projected.text).toContain('image/png，解码后 4 B，base64 已隐藏');
    expect(projected.text).not.toContain('QUJDRA==');
  });

  it.each([
    ['image/png', 'data:image/png;base64,QUJDRA=='],
    ['audio/mpeg', 'data:audio/mpeg;base64,QUJDRA=='],
  ])('hides a standalone %s data URL and reports its decoded byte count', (mimeType, dataUrl) => {
    const projected = projectSemanticValue(dataUrl);
    expect(projected).toEqual({
      kind: 'binary',
      text: `${mimeType}，解码后 4 B，base64 已隐藏`,
      mimeType,
      bytes: 4,
    });
    expect(projected.text).not.toContain('QUJDRA==');
  });

  it('hides the recorded prefix of a truncated media data URL', () => {
    const payload = 'QUJDRA==';
    const projected = projectSemanticValue(`data:image/png;base64,${payload}…[truncated]`);

    expect(projected).toMatchObject({ kind: 'truncated', raw: expect.stringContaining(payload) });
    expect(projected.text).toContain('image/png，解码后 4 B，base64 已隐藏');
    expect(projected.text).toContain('已截断');
    expect(projected.text).not.toContain(payload);
  });

  it.each(['image', 'audio'] as const)('preserves an MCP %s block structure while hiding its data field', (type) => {
    const mimeType = type === 'image' ? 'image/png' : 'audio/mpeg';
    const block = { type, data: 'QUJDRA==', mimeType, annotations: { audience: ['assistant'] } };
    const before = structuredClone(block);
    const projected = projectSemanticValue(block);

    expect(block).toEqual(before);
    expect(projected.kind).toBe('record');
    if (projected.kind !== 'record') throw new Error('expected record');
    expect(projected.fields.map((field) => field.key)).toEqual(['type', 'data', 'mimeType', 'annotations']);
    expect(projected.fields.find((field) => field.key === 'data')?.value).toEqual({
      kind: 'binary',
      text: `${mimeType}，解码后 4 B，base64 已隐藏`,
      mimeType,
      bytes: 4,
    });
    expect(JSON.stringify(projected)).not.toContain('QUJDRA==');
  });
});

describe('diffSemanticValues', () => {
  it('parses JSON container strings before calculating field changes', () => {
    const changes = diffSemanticValues(
      '{"status":"asked","keep":1,"nested":"{\\"enabled\\":false}"}',
      '{"status":"resolved","keep":1,"nested":"{\\"enabled\\":true}"}',
    );
    expect(changes.map(({ op, path }) => ({ op, path }))).toEqual([
      { op: 'replace', path: ['status'] },
      { op: 'replace', path: ['nested', 'enabled'] },
    ]);
  });

  it('recurses through objects while preserving null versus missing', () => {
    const changes = diffSemanticValues(
      { status: 'asked', profile: { note: null, stale: true } },
      { status: 'resolved', profile: { note: '已核实', added: null } },
    );
    expect(changes.map(({ op, path }) => ({ op, path }))).toEqual([
      { op: 'replace', path: ['status'] },
      { op: 'replace', path: ['profile', 'note'] },
      { op: 'remove', path: ['profile', 'stale'] },
      { op: 'add', path: ['profile', 'added'] },
    ]);
    expect(changes[3].after).toEqual({ kind: 'empty', text: '空值', explicit: true });
  });

  it('preserves duplicate primitive array additions/removals and reports a minimal reorder', () => {
    const changes = diffSemanticValues(['a', 'a', 'b'], ['a', 'b', 'a', 'c']);
    expect(changes.filter((change) => change.op === 'move')).toHaveLength(1);
    expect(changes.find((change) => change.op === 'move')).toMatchObject({
      op: 'move',
      fromIndex: expect.any(Number),
      toIndex: expect.any(Number),
    });
    expect(changes.filter((change) => change.op === 'add')).toHaveLength(1);
    expect(changes.find((change) => change.op === 'add')?.after).toMatchObject({ kind: 'text', text: 'c' });

    const removed = diffSemanticValues(['x', 'x', 'y'], ['x', 'y']);
    expect(removed.filter((change) => change.op === 'remove')).toHaveLength(1);
    expect(removed.find((change) => change.op === 'remove')?.before).toMatchObject({ text: 'x' });
  });

  it('matches object arrays by identity, reports reorder, and diffs fields recursively', () => {
    const changes = diffSemanticValues(
      [
        { id: 1, label: '甲', tags: ['旧'] },
        { id: 2, label: '乙' },
      ],
      [
        { id: 2, label: '乙（更新）' },
        { id: 1, label: '甲', tags: ['旧', '新'] },
        { id: 3, label: '丙' },
      ],
    );
    expect(changes.filter((change) => change.op === 'move')).toHaveLength(1);
    expect(changes.find((change) => change.op === 'move')?.identity).toEqual(expect.objectContaining({ field: 'id' }));
    expect(changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ op: 'replace', path: [0, 'label'], identity: { field: 'id', value: 2 } }),
        expect.objectContaining({ op: 'add', path: [1, 'tags', 1], identity: { field: 'id', value: 1 } }),
        expect.objectContaining({ op: 'add', path: [2], identity: { field: 'id', value: 3 } }),
      ]),
    );
  });

  it.each(['key', 'name', 'path', 'ref'])('uses %s as an object-array identity', (identityKey) => {
    const before = [{ [identityKey]: 'same', value: 1 }];
    const after = [{ [identityKey]: 'same', value: 2 }];
    const changes = diffSemanticValues(before, after);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      op: 'replace',
      path: [0, 'value'],
      identity: { field: identityKey, value: 'same' },
    });
  });

  it('supports explicitly positional tuple arrays', () => {
    const changes = diffSemanticValues({ point: [1, 2] }, { point: [1, 3] }, { positionalArrayPaths: [['point']] });
    expect(changes).toEqual([expect.objectContaining({ op: 'replace', path: ['point', 1] })]);
  });
});

describe('untrusted semantic material', () => {
  it('retains arbitrary keys and text even when they resemble system fields or values', () => {
    const input = {
      status: 'default',
      source: 'inbound',
      approval_policy: 'never',
      input_tokens: 1234,
      isStreaming: false,
      timestamp: '2026-01-01T00:00:00Z',
      nested: { status: 'plan' },
    };
    const projected = projectSemanticValue(input, { rawFieldNames: true, locale: 'en' });
    expect(projected.kind).toBe('record');
    if (projected.kind !== 'record') throw new Error('record required');
    expect(projected.fields.map(({ key, label }) => [key, label])).toEqual(Object.keys(input).map((key) => [key, key]));
    expect(projected.fields.find(({ key }) => key === 'input_tokens')?.value).toMatchObject({
      text: '1,234',
      raw: 1234,
    });
    expect(projected.fields.find(({ key }) => key === 'timestamp')?.value).toMatchObject({
      kind: 'text',
      text: input.timestamp,
      raw: input.timestamp,
    });
    expect(projected.fields.find(({ key }) => key === 'isStreaming')?.value).toMatchObject({
      kind: 'boolean',
      raw: false,
    });
    expect(projected.fields.find(({ key }) => key === 'source')?.value).toMatchObject({
      text: 'inbound',
      raw: 'inbound',
    });
    const nested = projected.fields.find(({ key }) => key === 'nested')?.value;
    expect(nested).toMatchObject({
      kind: 'record',
      fields: [{ key: 'status', label: 'status', value: { text: 'plan', raw: 'plan' } }],
    });
  });
});

describe('localized token quantity contract', () => {
  it('uses the original number for native plural selection and formatting, including existing numeric boundaries', async () => {
    const engine = i18next.createInstance();
    await engine.init({
      resources: semanticCopyResources,
      lng: 'en',
      fallbackLng: false,
      interpolation: { escapeValue: false },
    });
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja']) {
      await engine.changeLanguage(locale);
      for (const n of [0, 1, 2, 12345, 1.5, NaN, Infinity, -Infinity]) {
        const projected = projectSemanticValue(n, {
          path: ['input_tokens'],
          locale,
          m: (ref) => renderMessage(engine, ref),
        });
        const suffix =
          locale === 'en'
            ? new Intl.PluralRules(locale).select(n) === 'one'
              ? ' token'
              : ' tokens'
            : locale === 'zh-CN'
              ? ' token'
              : locale === 'zh-HK'
                ? ' 個 token'
                : 'トークン';
        expect(projected).toMatchObject({ kind: 'number', text: new Intl.NumberFormat(locale).format(n) + suffix });
        expect('raw' in projected && projected.raw).toBe(n);
      }
    }
  });
});
