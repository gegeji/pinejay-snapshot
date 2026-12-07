import { describe, expect, it } from 'vitest';

import { computeGroupMounts, filterKnowledgeBaseMounts, knowledgeBaseMountsFor } from './mount-policy.js';

const KB = '/data/nanoclaw/knowledge-base';
const mount = (hostPath: string, containerPath: string, readonly = false) => ({ hostPath, containerPath, readonly });

describe('knowledgeBaseMountsFor', () => {
  it('keeps the root, epub and language mounts under the full scope', () => {
    expect(knowledgeBaseMountsFor('book', KB, 'full').map((m) => [m.containerPath, m.readonly])).toEqual([
      ['kb', true],
      ['kb/epub', false],
      ['kb/language', false],
    ]);
    expect(knowledgeBaseMountsFor('course', KB, 'full')).toEqual([mount(KB, 'kb', true)]);
  });

  it('gives Book writable epub and language under the epub-language scope', () => {
    expect(knowledgeBaseMountsFor('book', KB, 'epub-language')).toEqual([
      mount(`${KB}/epub`, 'kb/epub'),
      mount(`${KB}/language`, 'kb/language'),
    ]);
  });

  it('gives Course the same subtrees read-only under the epub-language scope', () => {
    expect(knowledgeBaseMountsFor('course', KB, 'epub-language')).toEqual([
      mount(`${KB}/epub`, 'kb/epub', true),
      mount(`${KB}/language`, 'kb/language', true),
    ]);
  });
});

describe('filterKnowledgeBaseMounts', () => {
  const mounts = [
    mount(KB, 'kb', true),
    mount(`${KB}/talk`, 'kb/talk'),
    mount(`${KB}/language/wordbank`, 'wordbank'),
    mount('/data/other', 'other', true),
    mount(`${KB}-archive`, 'lookalike', true),
  ];

  it('drops nothing under the full scope', () => {
    expect(filterKnowledgeBaseMounts(mounts, KB, 'full')).toEqual(mounts);
  });

  it('drops the root and talk but keeps language subtrees and unrelated paths under epub-language', () => {
    expect(filterKnowledgeBaseMounts(mounts, KB, 'epub-language')).toEqual([
      mount(`${KB}/language/wordbank`, 'wordbank'),
      mount('/data/other', 'other', true),
      mount(`${KB}-archive`, 'lookalike', true),
    ]);
  });
});

describe('computeGroupMounts', () => {
  const macBook = [
    mount(KB, 'kb', true),
    mount(`${KB}/epub`, 'kb/epub'),
    mount(`${KB}/language`, 'kb/language'),
    mount('/data/extra', 'extra', true),
  ];

  it('is a no-op for an up-to-date Book group under the full scope', () => {
    expect(computeGroupMounts({ groupId: 'qa_book_x', existingMounts: macBook, kbPath: KB, scope: 'full' })).toEqual(
      macBook,
    );
  });

  it('removes a stored mount into the retired talk subtree under the full scope', () => {
    const stored = [...macBook.slice(0, 2), mount(`${KB}/talk`, 'kb/talk'), ...macBook.slice(2)];
    expect(computeGroupMounts({ groupId: 'qa_book_x', existingMounts: stored, kbPath: KB, scope: 'full' })).toEqual(
      macBook,
    );
  });

  it('rewrites a Book group to epub and language, keeping operator mounts after them', () => {
    expect(
      computeGroupMounts({ groupId: 'qa_book_x', existingMounts: macBook, kbPath: KB, scope: 'epub-language' }),
    ).toEqual([
      mount(`${KB}/epub`, 'kb/epub'),
      mount(`${KB}/language`, 'kb/language'),
      mount('/data/extra', 'extra', true),
    ]);
  });

  it('rewrites a Course group to the read-only subtrees, dropping the root it cannot mount', () => {
    expect(
      computeGroupMounts({
        groupId: 'course_art',
        existingMounts: [mount(KB, 'kb', true)],
        kbPath: KB,
        scope: 'epub-language',
      }),
    ).toEqual([mount(`${KB}/epub`, 'kb/epub', true), mount(`${KB}/language`, 'kb/language', true)]);
  });

  it('leaves a non-template group without any knowledge-base mount', () => {
    expect(
      computeGroupMounts({
        groupId: 'qa_agent',
        existingMounts: [mount(KB, 'kb', true), mount(`${KB}/talk`, 'kb/talk')],
        kbPath: KB,
        scope: 'epub-language',
      }),
    ).toEqual([]);
  });

  it('does not duplicate a Course mount an operator already added by hand', () => {
    expect(
      computeGroupMounts({
        groupId: 'course_hci',
        existingMounts: [mount(`${KB}/epub`, 'kb/epub', true)],
        kbPath: KB,
        scope: 'epub-language',
      }),
    ).toEqual([mount(`${KB}/epub`, 'kb/epub', true), mount(`${KB}/language`, 'kb/language', true)]);
  });
});
