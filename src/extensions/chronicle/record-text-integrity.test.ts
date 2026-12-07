import { describe, expect, it } from 'vitest';

import { inspectJsonValue, inspectRecord, inspectTextValue, repeatedSpan } from './record-text-integrity.js';

const flags = (column: string, value: string): string[] =>
  inspectTextValue(column, value).map((finding) => finding.flag);

describe('record text integrity — encoding rules', () => {
  it('flags a failed decode', () => {
    expect(flags('summary', '会议纪要�损坏')).toContain('replacement_char');
  });

  it('flags UTF-8 read as Latin-1', () => {
    expect(flags('summary', 'ä½ å¥½ï¼Œä¸–ç•Œ')).toContain('mojibake_latin1');
  });

  it('flags a lone surrogate half', () => {
    expect(flags('title', `broken ${String.fromCharCode(0xd83d)} tail`)).toContain('lone_surrogate');
  });

  it('flags control and private-use characters', () => {
    expect(flags('title', `a${String.fromCharCode(0x07)}b`)).toContain('control_char');
    expect(flags('title', `a${String.fromCharCode(0xe123)}b`)).toContain('private_use');
  });

  it('flags zero-width and non-breaking characters', () => {
    expect(flags('title', `\u59DA\u200B\u5B50\u94B0`)).toContain('invisible_char');
    expect(flags('title', `\u59DA\u00A0\u5B50\u94B0`)).toContain('invisible_char');
  });

  it('does not flag the zero-width joiner inside an emoji sequence', () => {
    expect(flags('summary', '\u{1F469}\u{1F3FB}\u200D\u{1F393}漫漫求学')).toEqual([]);
    expect(flags('summary', '\u{1F469}\u200D\u{1F393}')).toEqual([]);
  });

  it('still flags a zero-width joiner between ordinary characters', () => {
    expect(flags('summary', '姚\u200D子钰')).toContain('invisible_char');
  });

  it('flags escapes and entities that were never decoded', () => {
    expect(flags('summary', 'literal \\u4f60\\u597d here')).toContain('literal_escape');
    expect(flags('summary', 'Tom &amp; Jerry')).toContain('html_entity');
  });

  it('leaves legitimate non-ASCII text alone', () => {
    for (const value of [
      '闽南语罗马字 Pe̍h-ōe-jī 白话字',
      'cos β = cos φ cos ψ + sin φ sin ψ cos α',
      '10B×1024 维索引，性能下降≤10%',
      '①100亿×1%增删；②1亿切8个索引',
      'カタカナと漢字',
      'café résumé naïve',
    ]) {
      expect(flags('summary', value)).toEqual([]);
    }
  });
});

describe('record text integrity — delimiter balance', () => {
  it('flags a quote closed by the wrong delimiter plus a stray opener', () => {
    const value =
      '示例戌（2026-06-17）发朋友圈：“From here to everywhere🇦🇺》漫漫求学二十载，至此终章✨「，定位示例海外大学（Example University）。';
    expect(flags('summary', value)).toContain('unbalanced_delimiter');
  });

  it('does not flag enumeration markers in either script', () => {
    for (const value of [
      '坑点：1）窗户为落地玻璃贴膜，无法通风；2）房间充斥劣质香薰；3）不提供拖鞋',
      '例丙辛吐槽示例甜三点：1)行动慢；2)设多个闹钟却起不来；3)三分钟热度',
      '槟城首日饮食：肉骨茶与虾面(Prawn Mee)',
    ]) {
      expect(flags('summary', value)).toEqual([]);
    }
  });

  it('does not excuse an enumeration-shaped closer while a bracket is open', () => {
    expect(flags('summary', '配置（含 1] 项）说明')).toContain('unbalanced_delimiter');
  });

  it('flags a lone closer that is not an enumeration marker', () => {
    expect(flags('summary', '说明）结束')).toContain('unbalanced_delimiter');
  });

  it('accepts nested and adjacent pairs', () => {
    expect(flags('summary', '他说「这是《书名》里的（第一段）」，然后离开。')).toEqual([]);
  });
});

describe('record text integrity — repetition', () => {
  it('does not flag a long span that legitimately appears twice', () => {
    const span = ' Daylight in Transformations - Folding Light';
    expect(repeatedSpan(`公开项目页“2026 -${span}”中列出的学生；类别为 Special Prize:${span} - Asia`)).toBeNull();
  });

  it('flags a span repeated four times', () => {
    const span = '木工课上改用榫卯拼接做小板凳了，';
    expect(repeatedSpan(span.repeat(4))).not.toBeNull();
  });

  it('flags one glyph repeated past any natural use', () => {
    expect(flags('summary', `讨论${'啊'.repeat(8)}结束`)).toContain('repeated_char');
    expect(flags('summary', `讨论${'啊'.repeat(3)}结束`)).toEqual([]);
  });
});

describe('record text integrity — truncation and placeholders', () => {
  it('flags a field that stops on a clause separator', () => {
    expect(flags('summary', '用户回忆初中同学示例俊：初高中成绩长期处于最顶尖层级，')).toContain('truncated_tail');
  });

  it('flags a placeholder in an identity column', () => {
    expect(flags('display_name', '未知')).toContain('placeholder_value');
    expect(flags('content', 'N/A')).toContain('placeholder_value');
  });

  it('does not flag an honest unknown in a descriptive column', () => {
    expect(flags('date_text', '不详')).toEqual([]);
    expect(flags('location', '暂无')).toEqual([]);
  });
});

describe('record text integrity — JSON columns', () => {
  it('flags unparseable JSON', () => {
    expect(inspectJsonValue('metadata', '{not json').map((f) => f.flag)).toEqual(['invalid_json']);
  });

  it('inspects decoded string values, not the raw JSON', () => {
    expect(inspectJsonValue('aliases', JSON.stringify(['阿大', '示例癸']))).toEqual([]);
    expect(inspectJsonValue('metadata', JSON.stringify({ note: '会议纪要�损坏' })).map((f) => f.flag)).toContain(
      'replacement_char',
    );
  });
});

describe('record text integrity — record level', () => {
  it('reports the column each finding came from', () => {
    const result = inspectRecord('statements', 418, {
      excerpt: '发朋友圈',
      content: '发朋友圈：“From here to everywhere》至此终章「，定位示例海外大学',
    });
    expect(result.statuses).toEqual(['unbalanced_delimiter']);
    expect(result.findings[0]).toMatchObject({ column: 'content', flag: 'unbalanced_delimiter' });
  });

  it('reports a clean record with no statuses', () => {
    const result = inspectRecord('entities', 1, {
      canonical_name: '示例癸',
      display_name: '示例癸',
      aliases: JSON.stringify(['阿大']),
      metadata: JSON.stringify({ note: '五伯公 → 阿大 → 示例癸' }),
    });
    expect(result.statuses).toEqual([]);
    expect(result.findings).toEqual([]);
  });

  it('changes its fingerprint when a scanned column changes', () => {
    const base = { excerpt: 'A', content: 'B' };
    const a = inspectRecord('statements', 7, base);
    const b = inspectRecord('statements', 7, { ...base, content: 'C' });
    expect(a.inputFingerprint).not.toBe(b.inputFingerprint);
  });
});
