import { describe, expect, it } from 'vitest';

import { classifyGroupCategory, GROUP_CATEGORY_LABELS } from './group-category.js';

describe('classifyGroupCategory (display-classification)', () => {
  it('classifies qa_book_* folders as book-qa', () => {
    expect(classifyGroupCategory('qa_book_dune')).toBe('book-qa');
    expect(classifyGroupCategory('qa_book_')).toBe('book-qa');
  });

  it('classifies qa_generic_* folders as general-qa', () => {
    expect(classifyGroupCategory('qa_generic_topic_astronomy')).toBe('general-qa');
    expect(classifyGroupCategory('qa_generic_')).toBe('general-qa');
  });

  it('classifies course_* folders as teaching', () => {
    expect(classifyGroupCategory('course_algebra_101')).toBe('teaching');
  });

  it('falls back to admin for anything unmatched, without throwing', () => {
    expect(classifyGroupCategory('admin_agent')).toBe('admin');
    expect(classifyGroupCategory('soul_agent')).toBe('admin');
    expect(classifyGroupCategory('chronicle_agent')).toBe('admin');
    expect(classifyGroupCategory('feed_intel')).toBe('admin');
    expect(classifyGroupCategory('')).toBe('admin');
  });

  it('does not cross-match qa_book_ as qa_generic_ or vice versa', () => {
    expect(classifyGroupCategory('qa_bookish_notes')).toBe('admin'); // no trailing underscore boundary match beyond prefix
    expect(classifyGroupCategory('qa_generic_topic')).toBe('general-qa');
  });

  it('exposes a Chinese label for every category, including admin', () => {
    expect(GROUP_CATEGORY_LABELS['book-qa']).toBe('book QA');
    expect(GROUP_CATEGORY_LABELS['general-qa']).toBe('general QA');
    expect(GROUP_CATEGORY_LABELS.teaching).toBe('教学');
    expect(GROUP_CATEGORY_LABELS.admin).toBe('admin');
  });
});
