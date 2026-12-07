import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CourseStreamItem } from '../../hooks/useCourseLive';
import type { LearnedSectionSummary } from '../../hooks/useCourses';
import { CourseClassView } from './CourseClassView';

const section = (id: string, ordinal: number): LearnedSectionSummary =>
  ({
    id,
    ordinal,
    createdAt: '2026-08-01T10:00:00.000Z',
    summary: `摘要 ${id}`,
    lane: 0,
    pathEntryLabel: null,
    branchLabel: null,
  }) as unknown as LearnedSectionSummary;

const sections = [section('s1', 1), section('s2', 2), section('s3', 3)];
const numbers = new Map(sections.map((entry) => [entry.id, entry.ordinal]));
const items: CourseStreamItem[] = sections.map(
  (entry, index) =>
    ({
      kind: 'tutor_message',
      id: `t${index}`,
      at: `2026-08-0${index + 1}T10:00:00.000Z`,
      sessionId: 's',
      sectionId: entry.id,
      text: `讲解 ${entry.id}`,
      voiceScene: null,
      figures: [],
    }) as CourseStreamItem,
);

let resizeCallbacks: Array<() => void> = [];
let height = 1000;

beforeEach(() => {
  resizeCallbacks = [];
  height = 1000;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

function mount(props: Partial<Parameters<typeof CourseClassView>[0]> = {}) {
  const view = render(
    <CourseClassView
      sections={sections}
      numbers={numbers}
      items={items}
      optimistic={[]}
      loading={false}
      failed={false}
      actions={null}
      busy={false}
      onPick={() => {}}
      onRetry={() => {}}
      scrollTarget={null}
      footer={null}
      {...props}
    />,
  );
  const scroller = view.container.querySelector('[data-course-stream]') as HTMLElement;
  let top = 0;
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => height });
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 400 });
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value) => void (top = value),
  });
  return { ...view, scroller, setTop: (value: number) => void (top = value), getTop: () => top };
}

const grow = (to: number) => {
  height = to;
  act(() => resizeCallbacks.forEach((callback) => callback()));
};

describe('CourseClassView following the end', () => {
  it('stays at the end while figures and history lay out after the first paint', () => {
    const view = mount();
    grow(2600);
    expect(view.getTop()).toBe(2600);
    grow(4100);
    expect(view.getTop()).toBe(4100);
  });

  it('is not unpinned by the scroll event its own jump to the end causes', () => {
    const view = mount();
    view.setTop(1000);
    height = 3000;
    fireEvent.scroll(view.scroller);
    grow(3200);
    expect(view.getTop()).toBe(3200);
  });

  it('lets go once the reader scrolls up, and takes hold again at the end', () => {
    const view = mount();
    grow(3000);
    fireEvent.wheel(view.scroller);
    view.setTop(500);
    fireEvent.scroll(view.scroller);
    grow(3500);
    expect(view.getTop()).toBe(500);
    view.setTop(3500 - 400);
    fireEvent.scroll(view.scroller);
    grow(3900);
    expect(view.getTop()).toBe(3900);
  });
});

describe('CourseClassView reading position', () => {
  const place = (view: ReturnType<typeof mount>, tops: Record<string, number>) => {
    for (const [id, top] of Object.entries(tops)) {
      const node = view.container.querySelector(`[data-section-divider="${id}"]`) as HTMLElement;
      node.getBoundingClientRect = () => ({ top }) as DOMRect;
    }
    view.scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  };

  it('reports the lesson whose divider is nearest the top as the reader scrolls', () => {
    const onReading = vi.fn();
    const view = mount({ onReading });
    place(view, { s1: -1500, s2: -20, s3: 900 });
    fireEvent.wheel(view.scroller);
    view.setTop(1000);
    height = 5000;
    fireEvent.scroll(view.scroller);
    expect(onReading).toHaveBeenLastCalledWith('s2');
    place(view, { s1: -3000, s2: -1500, s3: 10 });
    fireEvent.scroll(view.scroller);
    expect(onReading).toHaveBeenLastCalledWith('s3');
  });

  it('reports the newest lesson at the end of the conversation', () => {
    const onReading = vi.fn();
    const view = mount({ onReading });
    place(view, { s1: -3000, s2: -1500, s3: 600 });
    view.setTop(600);
    fireEvent.scroll(view.scroller);
    expect(onReading).toHaveBeenLastCalledWith('s3');
  });

  it('reports a lesson asked for as the reading position, though it cannot reach the top', () => {
    const onReading = vi.fn();
    const view = mount({ onReading, scrollTarget: { id: 's2' } });
    const divider = view.container.querySelector('[data-section-divider="s2"]') as HTMLElement;
    divider.scrollIntoView = vi.fn();
    view.rerender(
      <CourseClassView
        sections={sections}
        numbers={numbers}
        items={items}
        optimistic={[]}
        loading={false}
        failed={false}
        actions={null}
        busy={false}
        onPick={() => {}}
        onRetry={() => {}}
        scrollTarget={{ id: 's2' }}
        onReading={onReading}
        footer={null}
      />,
    );
    place(view, { s1: -3000, s2: 300, s3: 600 });
    fireEvent.scroll(view.scroller);
    expect(onReading).toHaveBeenLastCalledWith('s2');
  });
});

describe('CourseClassView images the tutor sent as files', () => {
  const sent: CourseStreamItem = {
    kind: 'tutor_message',
    id: 'msg-img',
    at: '2026-08-04T10:00:00.000Z',
    sessionId: 'sess-1',
    sectionId: 's3',
    text: '表① 数据属性类型',
    voiceScene: null,
    figures: [],
    files: [
      { name: 'fig-2-7.png', kind: 'image' },
      { name: 'old.png', kind: 'image' },
      { name: 'notes.pdf', kind: 'file' },
    ],
  } as CourseStreamItem;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  let requested: string[] = [];

  beforeEach(() => {
    requested = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.endsWith('/fig-2-7.png')) return new Response(new Blob(['png']), { status: 200 });
        return new Response('missing', { status: 404 });
      }),
    );
    URL.createObjectURL = vi.fn(() => 'blob:sent-image');
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  });

  it('reads each image from the session attachments, shows it before the text, and keeps a missing one as a quiet line', async () => {
    const { container } = mount({ items: [...items, sent] });

    await vi.waitFor(() => expect(container.querySelector('[data-course-sent-image] img')).not.toBeNull());
    expect(requested).toEqual([
      '/api/runtime-board/sessions/sess-1/attachments/outbox/msg-img/fig-2-7.png',
      '/api/runtime-board/sessions/sess-1/attachments/outbox/msg-img/old.png',
    ]);
    const message = [...container.querySelectorAll('[data-course-message="tutor"]')].at(-1)!;
    const shown = message.querySelector('[data-course-sent-image]:not([data-figure-failed])')!;
    expect(shown.querySelector('img')).toHaveAttribute('src', 'blob:sent-image');
    expect(shown).toHaveTextContent('fig-2-7.png');
    expect(shown.querySelector('a')).toHaveAttribute('href', 'blob:sent-image');
    expect(shown.querySelector('a')).toHaveTextContent('查看原图');

    await vi.waitFor(() => expect(message.querySelector('[data-figure-failed]')).not.toBeNull());
    const gone = message.querySelector('[data-figure-failed]')!;
    expect(gone.querySelector('img')).toBeNull();
    expect(gone).toHaveTextContent('old.png');
    expect(gone).toHaveTextContent('图片已不在');

    const file = message.querySelector('[data-course-sent-file]')!;
    expect(file).toHaveTextContent('notes.pdf');
    expect(file.querySelector('img')).toBeNull();

    const order = [...message.children].map((child) =>
      child.hasAttribute('data-course-sent-image') || child.hasAttribute('data-course-sent-file')
        ? 'file'
        : child.tagName,
    );
    expect(order.lastIndexOf('file')).toBeLessThan(order.length - 1);
    expect(message.lastElementChild).toHaveTextContent('表① 数据属性类型');
  });

  it('shows a reply that only sent an image without an empty text block', async () => {
    const { container } = mount({
      items: [...items, { ...sent, text: '', files: [{ name: 'fig-2-7.png', kind: 'image' }] } as CourseStreamItem],
    });
    await vi.waitFor(() => expect(container.querySelector('[data-course-sent-image] img')).not.toBeNull());
    const message = [...container.querySelectorAll('[data-course-message="tutor"]')].at(-1)!;
    expect(message.lastElementChild).toHaveAttribute('data-course-sent-image');
  });

  it('in a long lesson fetches only the images near the viewport, and earlier ones once the reader scrolls back to them', async () => {
    const SPACING = 1000;
    const BOX = 260;
    const observers = new Set<{ check: () => void }>();
    let scroller: HTMLElement | null = null;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private targets: Element[] = [];
        private readonly margin: number;
        constructor(
          private readonly callback: IntersectionObserverCallback,
          options?: IntersectionObserverInit,
        ) {
          this.margin = Number.parseInt(options?.rootMargin ?? '0', 10);
          observers.add(this);
        }
        observe(target: Element) {
          this.targets.push(target);
          queueMicrotask(() => this.check());
        }
        unobserve() {}
        disconnect() {
          this.targets = [];
          observers.delete(this);
        }
        takeRecords() {
          return [];
        }
        check() {
          if (!this.targets.length || !scroller) return;
          const all = [...document.querySelectorAll('[data-course-sent-image]')];
          const top = scroller.scrollTop;
          const bottom = top + scroller.clientHeight;
          const entries = this.targets.map((target) => {
            const at = (all.indexOf(target) + 1) * SPACING - BOX - 100;
            const near = at < bottom + this.margin && at + BOX > top - this.margin;
            return { target, isIntersecting: near } as IntersectionObserverEntry;
          });
          this.callback(entries, this as unknown as IntersectionObserver);
        }
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        requested.push(String(input));
        return new Response(new Blob(['png']), { status: 200 });
      }),
    );
    const lessons = Array.from(
      { length: 12 },
      (_, index) =>
        ({
          ...sent,
          id: `msg-${index}`,
          at: `2026-08-04T10:${String(index).padStart(2, '0')}:00.000Z`,
          text: `第 ${index} 段`,
          files: [{ name: `p${index}.png`, kind: 'image' }],
        }) as CourseStreamItem,
    );
    const url = (index: number) => `/api/runtime-board/sessions/sess-1/attachments/outbox/msg-${index}/p${index}.png`;
    const view = mount({ items: [...items, ...lessons] });
    scroller = view.scroller;
    grow(lessons.length * SPACING);
    expect(view.getTop()).toBeGreaterThanOrEqual(lessons.length * SPACING - 400);

    await act(async () => {
      observers.forEach((observer) => observer.check());
    });
    await vi.waitFor(() => expect(requested).toEqual([url(11)]));
    const figures = [...view.container.querySelectorAll('[data-course-sent-image]')];
    expect(figures).toHaveLength(12);
    for (const figure of figures.slice(0, 11)) {
      expect(figure.querySelector('img')).toBeNull();
      expect(figure.querySelector('.h-\\[260px\\].max-md\\:h-\\[150px\\]')).not.toBeNull();
      expect(figure).not.toHaveAttribute('data-figure-failed');
    }

    view.setTop(0);
    await act(async () => {
      fireEvent.scroll(view.scroller);
      observers.forEach((observer) => observer.check());
    });
    await vi.waitFor(() => expect(requested).toEqual([url(11), url(0)]));
    await vi.waitFor(() => expect(figures[0].querySelector('img')).toHaveAttribute('src', 'blob:sent-image'));
    expect(figures[5].querySelector('img')).toBeNull();
  });
});
