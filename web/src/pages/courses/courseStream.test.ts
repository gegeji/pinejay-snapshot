import { describe, expect, it } from 'vitest';

import type { CourseStreamItem } from '../../hooks/useCourseLive';
import { groupBySection, mergeStreamItems, pendingTurnsOf, reconcileOptimistic, tutorIsWriting } from './courseStream';

const base = { sessionId: 's', sectionId: 'sec1' as string | null };
const learner = (id: string, at: string, text = id): CourseStreamItem => ({
  ...base,
  kind: 'learner_message',
  id,
  at,
  origin: 'web',
  text,
  voiceScene: null,
});
const tutor = (id: string, at: string, sectionId: string | null = 'sec1', text = id): CourseStreamItem => ({
  ...base,
  sectionId,
  kind: 'tutor_message',
  id,
  at,
  text,
  voiceScene: null,
  figures: [],
});

describe('mergeStreamItems', () => {
  it('keeps an item once by id and orders by time then id', () => {
    const first = [learner('a', '2026-01-01T00:00:01.000Z'), tutor('b', '2026-01-01T00:00:02.000Z')];
    const next = [tutor('b', '2026-01-01T00:00:02.000Z'), tutor('c', '2026-01-01T00:00:02.000Z')];
    expect(mergeStreamItems(first, next).map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('lets the newer copy of an item replace the older one', () => {
    const merged = mergeStreamItems(
      [tutor('b', '2026-01-01T00:00:02.000Z')],
      [tutor('b', '2026-01-01T00:00:02.000Z', 'sec1', 'edited')],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].kind === 'tutor_message' && merged[0].text).toBe('edited');
  });

  it('returns the same list when nothing is new', () => {
    const current = [learner('a', '2026-01-01T00:00:01.000Z')];
    expect(mergeStreamItems(current, [])).toBe(current);
  });
});

describe('reconcileOptimistic', () => {
  const sent = { requestId: 'r1', text: '为什么', at: '2026-01-01T00:00:05.000Z', status: 'sent' as const };

  it('drops a message once its Host id is in the stream', () => {
    const items = [learner('m9', '2026-01-01T00:00:06.000Z', '为什么')];
    expect(reconcileOptimistic([{ ...sent, messageId: 'm9' }], items)).toEqual([]);
  });

  it('keeps a message the stream has not carried yet, and a failed one', () => {
    const items = [learner('m1', '2026-01-01T00:00:01.000Z')];
    const failed = { ...sent, requestId: 'r2', status: 'failed' as const };
    expect(reconcileOptimistic([{ ...sent, messageId: 'm9' }, failed], items)).toHaveLength(2);
  });

  it('matches a sent message without an id by its text', () => {
    const items = [learner('m9', '2026-01-01T00:00:06.000Z', '为什么')];
    expect(reconcileOptimistic([sent], items)).toEqual([]);
  });
});

describe('groupBySection', () => {
  it('starts a block at each change of lesson', () => {
    const blocks = groupBySection([
      tutor('a', '2026-01-01T00:00:01.000Z', null),
      tutor('b', '2026-01-01T00:00:02.000Z', 's1'),
      { ...learner('c', '2026-01-01T00:00:03.000Z'), sectionId: 's1' },
      tutor('d', '2026-01-01T00:00:04.000Z', 's2'),
    ]);
    expect(blocks.map((block) => [block.sectionId, block.items.length])).toEqual([
      [null, 1],
      ['s1', 2],
      ['s2', 1],
    ]);
  });
});

describe('tutorIsWriting', () => {
  const now = Date.parse('2026-01-01T00:01:00.000Z');
  it('is true after a learner turn with no reply, false after a tutor turn', () => {
    expect(tutorIsWriting([learner('a', '2026-01-01T00:00:30.000Z')], [], now)).toBe(true);
    expect(
      tutorIsWriting([learner('a', '2026-01-01T00:00:30.000Z'), tutor('b', '2026-01-01T00:00:40.000Z')], [], now),
    ).toBe(false);
  });
  it('stops waiting on a turn that is long past', () => {
    expect(tutorIsWriting([learner('a', '2025-12-31T00:00:00.000Z')], [], now)).toBe(false);
  });
  it('counts a message being sent but not one that failed', () => {
    const entry = { requestId: 'r', text: 'x', at: '2026-01-01T00:00:50.000Z', status: 'sending' as const };
    expect(tutorIsWriting([], [entry], now)).toBe(true);
    expect(tutorIsWriting([], [{ ...entry, status: 'failed' }], now)).toBe(false);
  });
});

describe('pendingTurnsOf', () => {
  it('lists the learner items at the end of the stream and the messages still being sent', () => {
    const items = [
      tutor('t1', '2026-01-01T00:00:01.000Z'),
      {
        ...base,
        kind: 'selection',
        id: 'sel',
        at: '2026-01-01T00:00:02.000Z',
        origin: 'web',
        label: '还没懂，换个讲法',
      } as CourseStreamItem,
    ];
    const optimistic = [
      { requestId: 'r', text: '再讲一遍', at: '2026-01-01T00:00:03.000Z', status: 'sending' as const },
    ];
    expect(pendingTurnsOf(items, optimistic)).toEqual([
      { id: 'sel', text: '还没懂，换个讲法' },
      { id: 'r', text: '再讲一遍', state: 'sending', requestId: 'r' },
    ]);
    expect(pendingTurnsOf([tutor('t2', '2026-01-01T00:00:04.000Z')], [])).toEqual([]);
  });
});
