import i18next from 'i18next';
import { describe, expect, it } from 'vitest';
import { coursesResources } from './courses-copy.js';
import { handbookResources } from './handbook-copy.js';
import { message, type MessageRef } from './messages.js';
import { renderMessage } from './render.js';

type Case = { ref: (n: number) => MessageRef; one: string; other: string };
const cases: Case[] = [
  {
    ref: (total) => message('courses.ui.usageCoverage', { known: 0, total }),
    one: '0 / {n} course has usage records',
    other: '0 / {n} courses have usage records',
  },
  {
    ref: (n) => message('courses.ui.costUnrecorded', { n }),
    one: '{n} course, cost not recorded',
    other: '{n} courses, cost not recorded',
  },
  {
    ref: (total) => message('courses.ui.costCoverage', { known: 0, total }),
    one: '0 / {n} turn has cost records',
    other: '0 / {n} turns have cost records',
  },
  {
    ref: (n) => message('courses.ui.courseTotal', { n }),
    one: 'Total across {n} course',
    other: 'Total across {n} courses',
  },
  {
    ref: (turns) => message('courses.ui.usageTurns', { tokens: '7', turns }),
    one: '7 tokens, {n} turn',
    other: '7 tokens, {n} turns',
  },
  { ref: (n) => message('courses.ui.pastSections', { n }), one: '{n} lesson, passed', other: '{n} lessons, passed' },
  { ref: (n) => message('courses.ui.sectionCount', { n }), one: '{n} lesson', other: '{n} lessons' },
  { ref: (n) => message('courses.ui.branchCount', { n }), one: 'Including {n} detour', other: 'Including {n} detours' },
  { ref: (n) => message('courses.ui.itemCount', { n }), one: '{n} item', other: '{n} items' },
  { ref: (n) => message('courses.ui.modelCount', { n }), one: '{n} model', other: '{n} models' },
  { ref: (n) => message('courses.ui.turnCount', { n }), one: '{n} turn', other: '{n} turns' },
  { ref: (n) => message('courses.ui.messageCount', { n }), one: '{n} message', other: '{n} messages' },
  {
    ref: (n) => message('courses.ui.stageModules', { n, status: 'active' }),
    one: '{n} module, active',
    other: '{n} modules, active',
  },
  { ref: (n) => message('courses.ui.recordCount', { n }), one: '{n} learning record', other: '{n} learning records' },
  { ref: (n) => message('courses.ui.occurrences', { n }), one: '{n} occurrence', other: '{n} occurrences' },
  { ref: (n) => message('handbook.searchCount', { n }), one: '{n} document', other: '{n} documents' },
  { ref: (n) => message('handbook.diff.addedWords', { n }), one: '+{n} word', other: '+{n} words' },
  { ref: (n) => message('handbook.diff.deletedWords', { n }), one: '−{n} word', other: '−{n} words' },
  {
    ref: (n) => message('handbook.diff.expandContext', { n }),
    one: 'Expand {n} unchanged line',
    other: 'Expand {n} unchanged lines',
  },
];

const locales = ['zh-CN', 'en', 'zh-HK', 'ja'] as const;
const resources = Object.fromEntries(
  locales.map((locale) => [
    locale,
    {
      translation: {
        ...coursesResources[locale].translation,
        ...handbookResources[locale].translation,
      },
    },
  ]),
);

describe('course and handbook native count grammar', () => {
  for (const locale of locales) {
    it(`${locale} renders all 19 affected quantities at 0, 1 and 2 without fallback`, async () => {
      const engine = i18next.createInstance();
      await engine.init({ lng: locale, fallbackLng: false, resources, interpolation: { escapeValue: false } });
      const missing: string[] = [];
      for (const entry of cases)
        for (const n of [0, 1, 2]) {
          const ref = entry.ref(n);
          const rendered = renderMessage(engine, ref, (key) => missing.push(key));
          expect(rendered).not.toBe(ref.key);
          expect(rendered).not.toContain('{{');
          expect(rendered).toContain(String(n));
          if (locale === 'en') expect(rendered).toBe((n === 1 ? entry.one : entry.other).replace('{n}', String(n)));
        }
      expect(missing).toEqual([]);
    });
  }
});
