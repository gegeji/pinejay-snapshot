export type GroupCategory = 'admin' | 'book-qa' | 'general-qa' | 'teaching';

const CATEGORY_PATTERNS: ReadonlyArray<{ category: GroupCategory; pattern: RegExp }> = [
  { category: 'book-qa', pattern: /^qa_book_/ },
  { category: 'general-qa', pattern: /^qa_generic_/ },
  { category: 'teaching', pattern: /^course_/ },
];

export const GROUP_CATEGORY_LABELS: Record<GroupCategory, string> = {
  'general-qa': 'general QA',
  'book-qa': 'book QA',
  teaching: '教学',
  admin: 'admin',
};

export function classifyGroupCategory(folder: string): GroupCategory {
  for (const { category, pattern } of CATEGORY_PATTERNS) {
    if (pattern.test(folder)) return category;
  }
  return 'admin';
}
