import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { CoursePathEntry, LearnedSectionSummary } from '../../hooks/useCourses';
import { layoutCourseGraph, STRIP_OPTIONS } from './courseGraph';
import { CourseMapStrip, nearestStripNode } from './CourseMapStrip';

const path: CoursePathEntry[] = ['a', 'b'].map((id) => ({ id, label: `模块 ${id}`, description: null, concepts: [] }));
const lessons: LearnedSectionSummary[] = Array.from({ length: 76 }, (_, index) => ({
  id: `l${index + 1}`,
  ordinal: index + 1,
  sessionId: 's',
  sourceMessageId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  summary: `第 ${index + 1} 节的一句话摘要`,
  deliveryKind: null,
  navigationEvent: null,
  lane: 0,
  goalIds: [],
  relatedConcepts: [],
  pathEntryId: index < 40 ? 'a' : 'b',
  pathEntryLabel: index < 40 ? 'a' : 'b',
  branchLabel: null,
  conversationTurnCount: 2,
  assessmentStatus: 'not_recorded',
}));
const layout = layoutCourseGraph(lessons, [], path, [], 'b', 'l76', STRIP_OPTIONS);
const numbers = new Map(lessons.map((entry) => [entry.id, entry.ordinal]));
const nodes = layout.modules.flatMap((module) => module.nodes);

function mount(readingId: string | null) {
  const onPick = vi.fn();
  const view = render(
    <CourseMapStrip
      layout={layout}
      narrow={false}
      currentLabel="第 76 节"
      numbers={numbers}
      readingId={readingId}
      onPick={onPick}
    />,
  );
  const hit = view.container.querySelector('[data-strip-hit]') as HTMLElement;
  const inner = hit.parentElement as HTMLElement;
  inner.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: layout.length, bottom: 36, width: layout.length, height: 36 }) as DOMRect;
  return { ...view, hit, onPick };
}

describe('CourseMapStrip', () => {
  it('finds the nearest point of a 76-lesson course from a position between points', () => {
    const target = nodes[26];
    expect(nearestStripNode(nodes, target.u + 2, 26)?.section?.id).toBe('l27');
    expect(nearestStripNode(nodes, target.u - 2, 26)?.section?.id).toBe('l27');
    expect(nearestStripNode(nodes, target.u, 14)?.section?.id).toBe('l27');
    expect(nearestStripNode(nodes, target.u, 120)).toBeNull();
  });

  it('marks the lesson being read and numbers it, besides the ring on the newest lesson', () => {
    const view = mount('l27');
    expect(view.container.querySelector('[data-strip-reading-marker]')).toBeTruthy();
    expect(view.container.querySelector('[data-strip-reading-label]')).toHaveTextContent('第 27 节');
    expect(view.container.querySelector('[data-current-main-path]')).toHaveAttribute('data-strip-node', 'l76');
  });

  it('shows one marker when the reading position is the newest lesson', () => {
    const view = mount('l76');
    expect(view.container.querySelector('[data-strip-reading-marker]')).toBeNull();
    expect(view.container.querySelector('[data-strip-reading-label]')).toBeNull();
  });

  it('previews the hovered point with its number and summary, ringed, and picks the nearest point on click', () => {
    const view = mount(null);
    const x = nodes[26].u + 1;
    fireEvent.pointerMove(view.hit, { clientX: x, clientY: 26 });
    const tip = document.querySelector('[data-point-tooltip]')!;
    expect(tip).toHaveTextContent('第 27 节');
    expect(tip).toHaveTextContent('第 27 节的一句话摘要');
    expect(view.container.querySelector('[data-strip-hover-ring]')).toBeTruthy();
    fireEvent.click(view.hit, { clientX: x, clientY: 26 });
    expect(view.onPick).toHaveBeenCalledWith('l27');
    fireEvent.pointerLeave(view.hit);
    expect(document.querySelector('[data-point-tooltip]')).toBeNull();
  });

  it('previews on keyboard focus too', () => {
    const view = mount(null);
    fireEvent.focus(view.container.querySelector('[data-strip-node="l10"]')!);
    expect(document.querySelector('[data-point-tooltip]')).toHaveTextContent('第 10 节的一句话摘要');
  });

  it('pans back to the newest lesson when the reader reaches it, with no second marker', () => {
    const offsets = new WeakMap<object, number>();
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const left = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollLeft');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 200 });
    Object.defineProperty(HTMLElement.prototype, 'scrollLeft', {
      configurable: true,
      get() {
        return offsets.get(this) ?? 0;
      },
      set(value: number) {
        offsets.set(this, value);
      },
    });
    try {
      const view = mount('l5');
      const scroller = view.container.querySelector('[data-course-strip]')!;
      expect(scroller.scrollLeft).toBeLessThan(100);
      view.rerender(
        <CourseMapStrip
          layout={layout}
          narrow={false}
          currentLabel="第 76 节"
          numbers={numbers}
          readingId="l76"
          onPick={() => {}}
        />,
      );
      const newest = nodes[75].u;
      expect(scroller.scrollLeft).toBeGreaterThan(newest - 200);
      expect(scroller.scrollLeft).toBeLessThanOrEqual(newest);
      expect(view.container.querySelector('[data-strip-reading-marker]')).toBeNull();
    } finally {
      if (width) Object.defineProperty(HTMLElement.prototype, 'clientWidth', width);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
      if (left) Object.defineProperty(HTMLElement.prototype, 'scrollLeft', left);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollLeft;
    }
  });
});
