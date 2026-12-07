import { describe, expect, it } from 'vitest';

import { labelCellValue, labelValue, observationAspectLabel, observationCategoryCaption } from './displayLabels';

describe('observation display labels', () => {
  it('localizes the seven controlled families', () => {
    expect(observationAspectLabel('feeling')).toBe('感受');
    expect(observationAspectLabel('assessment')).toBe('评价');
    expect(observationCategoryCaption('assessment', 'assessment')).toBe('观察类别');
  });

  it('keeps unknown historical topics distinct and removes date suffixes', () => {
    expect(observationAspectLabel('pricing_risk_2026_07_07')).toBe('pricing risk');
    expect(observationAspectLabel('career_shift_2026_07_07')).toBe('career shift');
    expect(observationAspectLabel('career_shift_2026')).toBe('career shift');
    expect(observationAspectLabel('pricing_risk_2026_07_07')).not.toBe(
      observationAspectLabel('career_shift_2026_07_07'),
    );
    expect(observationCategoryCaption(null, 'pricing_risk_2026_07_07')).toBe('历史主题');
  });

  it('preserves a Chinese historical topic', () => {
    expect(observationAspectLabel('生活变化')).toBe('生活变化');
  });
});

describe('labelValue', () => {
  it('never splits on comma — free-text archive columns legitimately contain them', () => {
    expect(labelValue('he said, ok, ok, then left')).toBe('he said, ok, ok, then left');
    expect(labelValue('cost was 1,234 yuan')).toBe('cost was 1,234 yuan');
    expect(labelValue('早上跟老王说, 下午再说, 早上跟老王说')).toBe('早上跟老王说, 下午再说, 早上跟老王说');
  });

  it('still translates a known single vocabulary token', () => {
    expect(labelValue('social')).toBe('社交');
  });

  it('translates JSON arrays and dynamic machine labels without treating prose commas as lists', () => {
    expect(labelValue('["social","food","social"]')).toBe('社交、饮食');
    expect(labelValue('lexical_overlap:3')).toBe('词语重合 3 项');
    expect(labelValue('relation_chain_gap:via_event_42')).toBe('关系链缺口（经事件 #42）');
  });
});

describe('labelCellValue', () => {
  it('applies CSV-list handling only to known list columns (source_flags, categories)', () => {
    expect(labelCellValue('source_flags', 'social,food')).toBe('社交、饮食');
    expect(labelCellValue('categories', 'work,work,career')).toBe('工作、职业');
  });

  it('leaves free-text columns untouched even though they contain commas', () => {
    expect(labelCellValue('text_preview', 'he said, ok, ok, then left')).toBe('he said, ok, ok, then left');
    expect(labelCellValue('content', '早上跟老王说, 下午再说, 早上跟老王说')).toBe(
      '早上跟老王说, 下午再说, 早上跟老王说',
    );
  });

  it('preserves JSON arrays and dynamic machine labels in known list columns', () => {
    expect(labelCellValue('categories', '["work","life","work"]')).toBe('工作、人生');
    expect(labelCellValue('source_flags', 'lexical_overlap:2,social')).toBe('词语重合 2 项、社交');
  });
});

describe('event relation display labels', () => {
  it('distinguishes the precise primitives and marks retired labels as legacy', () => {
    expect(labelValue('evidence_for')).toBe('为此提供证据');
    expect(labelValue('resolves')).toBe('解决');
    expect(labelValue('outcome_of')).toBe('是其实际结果');
    expect(labelValue('supersedes')).toBe('取代');
    expect(labelValue('updates')).toContain('待重分类');
    expect(labelValue('resolved_by')).toContain('待重分类');
  });
});
