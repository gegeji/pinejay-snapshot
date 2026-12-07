import { describe, expect, it } from 'vitest';

import { foldedAliasAdditions, normalizeHan } from './han-normalize.js';

describe('normalizeHan', () => {
  it('folds traditional Han to simplified', () => {
    expect(normalizeHan('示例一軒')).toBe('示例一轩');
    expect(normalizeHan('復讀')).toBe('复读');
    expect(normalizeHan('犒勞')).toBe('犒劳');
  });

  it('is idempotent on already-simplified text', () => {
    expect(normalizeHan('示例一轩')).toBe('示例一轩');
    expect(normalizeHan('复读')).toBe('复读');
  });

  it('passes empty/falsy input through', () => {
    expect(normalizeHan('')).toBe('');
  });

  it('leaves ASCII and digits untouched', () => {
    expect(normalizeHan('Alice 2026')).toBe('Alice 2026');
  });
});

describe('foldedAliasAdditions', () => {
  it('adds the simplified form of a traditional canonical name', () => {
    expect(foldedAliasAdditions('示例一軒', '示例一軒', [])).toEqual(['示例一轩']);
  });

  it('returns nothing when names are already simplified', () => {
    expect(foldedAliasAdditions('示例一轩', '示例一轩', ['小杨'])).toEqual([]);
  });

  it('does not duplicate a simplified form already present as canonical/display/alias', () => {
    expect(foldedAliasAdditions('示例一軒', '示例一軒', ['示例一轩'])).toEqual([]);
    expect(foldedAliasAdditions('示例一轩', '示例一轩', ['示例一軒'])).toEqual([]);
  });

  it('folds a traditional alias whose simplified form is otherwise absent', () => {
    expect(foldedAliasAdditions('小明', '小明', ['陳先生'])).toEqual(['陈先生']);
  });

  it('deduplicates additions across multiple sources folding to the same form', () => {
    expect(foldedAliasAdditions('示例偉', '示例偉', ['示例偉'])).toEqual(['示例伟']);
  });
});
