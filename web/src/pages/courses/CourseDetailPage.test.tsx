import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import type { CourseDetail, CourseSectionDetail } from '../../hooks/useCourses';
import CourseDetailPage from './CourseDetailPage';

afterEach(() => vi.restoreAllMocks());

const detail: CourseDetail = {
  courseKey: 'course_art',
  title: '艺术导论',
  planMode: 'runtime',
  lifecycleStatus: 'active',
  purpose: '学习如何观看、描述、分析和解释艺术作品。',
  currentPosition: {
    state: 'active',
    pathEntryId: 'ways-of-seeing',
    pathEntryLabel: '观看与描述',
    focusOutcomes: [{ id: 'o1', label: '视觉素养' }],
    detourQuestion: null,
    lastDeliverySummary: '区分描述与解释。',
    updatedAt: '2026-08-01T10:00:00.000Z',
  },
  learnedSectionCount: 2,
  studyTime: { last7dMinutes: 240 },
  updatedAt: '2026-08-01T10:00:00.000Z',
  readErrors: [],
  learnerKey: 'owner',
  outcomes: [{ id: 'o1', description: '用有依据的语言分析真实艺术作品。' }],
  mainPath: [
    { id: 'ways-of-seeing', label: '观看与描述', description: null, concepts: ['description'] },
    { id: 'visual-language', label: '视觉语言', description: null, concepts: ['line'] },
  ],
  preferences: ['每次约 10 分钟', '优先使用真实作品图像'],
  teachingGuidance: ['先观察，再解释。'],
  correctionGuidance: ['不要把接触材料当成掌握证据。'],
  latestRevisionSummary: '把真实作品案例提前。',
  activeStage: {
    id: 'stage-1',
    stageKey: 'foundations',
    ordinal: 1,
    title: '基础鉴赏',
    status: 'active',
    entryKind: 'initial',
    exitKind: null,
    purpose: '学习如何观看、描述、分析和解释艺术作品。',
    outcomeCount: 1,
    moduleCount: 2,
    transitionReason: '初始课程阶段。',
    startedAt: '2026-07-01T00:00:00.000Z',
    endedAt: null,
  },
  stages: [
    {
      id: 'stage-1',
      stageKey: 'foundations',
      ordinal: 1,
      title: '基础鉴赏',
      status: 'active',
      entryKind: 'initial',
      exitKind: null,
      purpose: '学习如何观看、描述、分析和解释艺术作品。',
      outcomeCount: 1,
      moduleCount: 2,
      transitionReason: '初始课程阶段。',
      startedAt: '2026-07-01T00:00:00.000Z',
      endedAt: null,
    },
  ],
  usage: {
    allTime: {
      tokensIn: 1200,
      tokensOut: 400,
      cacheReadTokens: 300,
      cacheWriteTokens: 20,
      cacheReadKnownTurns: 3,
      cacheWriteKnownTurns: 2,
      costUsd: 1.2,
      costKnown: true,
      costKnownTurns: 3,
      estimatedCostUsd: 0,
      turnCount: 3,
    },
    last7d: {
      tokensIn: 800,
      tokensOut: 200,
      cacheReadTokens: 200,
      cacheWriteTokens: 10,
      cacheReadKnownTurns: 2,
      cacheWriteKnownTurns: 1,
      costUsd: 0.8,
      costKnown: true,
      costKnownTurns: 2,
      estimatedCostUsd: 0,
      turnCount: 2,
    },
    byProviderModel: [
      {
        provider: 'claude',
        modelId: 'opus',
        tokensIn: 1200,
        tokensOut: 400,
        cacheReadTokens: 300,
        cacheWriteTokens: 20,
        cacheReadKnownTurns: 3,
        cacheWriteKnownTurns: 2,
        costUsd: 1.2,
        costKnown: true,
        costKnownTurns: 3,
        estimatedCostUsd: 0,
        turnCount: 3,
      },
    ],
  },
  sections: [
    {
      id: 'lesson-1',
      ordinal: 1,
      sessionId: 's1',
      sourceMessageId: 'user-1',
      createdAt: '2026-07-31T10:00:00.000Z',
      summary: '用湿婆舞王区分观察和解释。',
      deliveryKind: 'worked_example',
      navigationEvent: 'teaching_delivered',
      lane: 0,
      goalIds: ['o1'],
      relatedConcepts: ['description', 'context'],
      pathEntryId: 'ways-of-seeing',
      pathEntryLabel: '观看与描述',
      branchLabel: null,
      conversationTurnCount: 3,
      assessmentStatus: 'not_recorded',
    },
    {
      id: 'lesson-2',
      ordinal: 2,
      sessionId: 's1',
      sourceMessageId: 'nav-1',
      createdAt: '2026-08-01T10:00:00.000Z',
      summary: '用雅典学院解释构图与焦点。',
      deliveryKind: 'teaching',
      navigationEvent: 'teaching_delivered',
      lane: 0,
      goalIds: ['o1'],
      relatedConcepts: ['composition'],
      pathEntryId: 'visual-language',
      pathEntryLabel: '视觉语言',
      branchLabel: null,
      conversationTurnCount: 2,
      assessmentStatus: 'not_recorded',
    },
  ],
  edges: [{ id: 'e1', source: 'lesson-1', target: 'lesson-2', kind: 'main' }],
};

const section: CourseSectionDetail = {
  courseKey: 'course_art',
  section: detail.sections[0],
  conversation: [
    {
      id: 'user-1',
      role: 'learner',
      kind: 'chat-sdk',
      createdAt: '2026-07-31T09:59:00.000Z',
      text: '如何看这件作品？',
    },
    {
      id: 'reply-1',
      role: 'tutor',
      kind: 'chat',
      createdAt: '2026-07-31T10:00:00.000Z',
      text: '![湿婆舞王](https://example.com/nataraja.jpg)\n先描述可以看见的内容，再解释。',
    },
  ],
  readErrors: [],
};

const actionsView = {
  canSelect: true,
  handoff: {
    id: 'h1',
    actions: [
      { key: 'continue', label: '懂了，下一讲', token: 't-continue' },
      { key: 'reexplain', label: '还没懂，换个讲法', token: 't-reexplain' },
      { key: 'example', label: '举个例子', token: 't-example' },
      { key: 'practice', label: '练一下', token: 't-practice' },
      { key: 'enable_auto', label: '连续讲解：关', token: 't-auto' },
    ],
  },
  practice: null,
};

const streamItems = [
  {
    kind: 'learner_message',
    id: 'u1',
    at: '2026-07-31T09:59:00.000Z',
    sessionId: 's1',
    sectionId: 'lesson-1',
    origin: 'telegram',
    text: '如何看这件作品？',
    voiceScene: null,
  },
  {
    kind: 'tutor_message',
    id: 'r1',
    at: '2026-07-31T10:00:00.000Z',
    sessionId: 's1',
    sectionId: 'lesson-1',
    text: '先描述可以看见的内容。',
    voiceScene: null,
    figures: [],
  },
  {
    kind: 'selection',
    id: 'selection:a',
    at: '2026-08-01T09:59:00.000Z',
    sessionId: 's1',
    sectionId: 'lesson-2',
    origin: 'telegram',
    label: '懂了，下一讲',
  },
  {
    kind: 'tutor_message',
    id: 'r2',
    at: '2026-08-01T10:00:00.000Z',
    sessionId: 's1',
    sectionId: 'lesson-2',
    text: '构图决定视线的去向。',
    voiceScene: null,
    figures: [{ widgetId: 'w1', title: '构图示意' }],
  },
];

interface Setup {
  course?: CourseDetail;
  actions?: typeof actionsView;
  actionResponse?: { status: number; body: unknown };
  streamGate?: Promise<void>;
  actionGate?: Promise<void>;
}

function stub({
  course = detail,
  actions = actionsView,
  actionResponse,
  streamGate,
  actionGate,
}: Setup = {}): ReturnType<typeof vi.fn> {
  const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/sections/lesson-1')) return json(section);
    if (url.endsWith('/sections/lesson-2'))
      return json({
        ...section,
        section: detail.sections[1],
        conversation: [
          {
            id: 'r2',
            role: 'tutor',
            kind: 'chat',
            createdAt: '2026-08-01T10:00:00.000Z',
            text: '构图决定视线的去向。',
            figures: [{ widgetId: 'w1', title: '构图示意' }],
          },
        ],
      });
    if (url.includes('/stream')) {
      await streamGate;
      return json({ courseKey: 'course_art', items: streamItems, cursor: 'c1', hasMore: false, readErrors: [] });
    }
    if (url.endsWith('/actions')) return json(actions);
    if (url.includes('/actions/') && init?.method === 'POST') {
      await actionGate;
      return actionResponse
        ? json(actionResponse.body, actionResponse.status)
        : json({ status: 'accepted', selectedLabel: '懂了，下一讲', selectedVia: 'web' });
    }
    if (url.endsWith('/messages') && init?.method === 'POST')
      return json({ messageId: 'web-msg-1', created: true }, 202);
    if (url === '/api/runtime-board/courses/course_art') return json(course);
    return json({}, 404);
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

function renderPage(): void {
  render(
    <MemoryRouter initialEntries={['/courses/course_art']}>
      <Routes>
        <Route path="/courses/:courseKey" element={<CourseDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const planning: CourseDetail = {
  ...detail,
  lifecycleStatus: 'planning',
  currentPosition: { ...detail.currentPosition, state: 'planning' },
};

beforeEach(() => window.localStorage.clear());

describe('CourseDetailPage modes', () => {
  it('opens a course in progress in class mode, with the conversation divided by lesson', async () => {
    stub();
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-course-mode="class"]')).toBeTruthy());
    await screen.findByText('构图决定视线的去向。');
    expect(document.querySelector('[data-section-divider="lesson-1"]')).toHaveTextContent('第 1 节 观看与描述');
    expect(document.querySelector('[data-section-divider="lesson-2"]')).toHaveTextContent('第 2 节 视觉语言');
    expect(document.querySelector('[data-course-figure] img')).toHaveAttribute('src', '/api/widgets/w1.png');
    expect(document.querySelector('[data-course-strip]')).toBeTruthy();
  });

  it('opens a course still in planning as the map, and remembers the last choice', async () => {
    stub({ course: planning });
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-course-mode="map"]')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '上课' }));
    await waitFor(() => expect(document.querySelector('[data-course-mode="class"]')).toBeTruthy());
    expect(window.localStorage.getItem('pinejay.course-page-mode')).toBe('class');
  });

  it('opens in the mode the browser used last, whatever the course state', async () => {
    window.localStorage.setItem('pinejay.course-page-mode', 'map');
    stub();
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-course-mode="map"]')).toBeTruthy());
  });
});

describe('CourseDetailPage map mode', () => {
  beforeEach(() => window.localStorage.setItem('pinejay.course-page-mode', 'map'));

  it('draws the chapters, the path and the current position, with the lesson card on the right', async () => {
    stub();
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-course-map]')).toBeTruthy());
    expect(document.querySelectorAll('[data-chapter-band]').length).toBe(2);
    expect(document.querySelector('[data-module-title="ways-of-seeing"]')).toHaveTextContent('观看与描述，1 节');
    expect(document.querySelectorAll('[data-section-node]').length).toBe(2);
    expect(document.querySelector('[data-section-node="lesson-1"]')).toHaveTextContent('');
    expect(document.querySelector('[data-current-main-path="true"]')).toHaveAttribute('data-section-node', 'lesson-2');
    expect(document.querySelector('[data-current-label]')).toHaveTextContent('第 2 节');
    expect(document.querySelector('[data-current-position]')).toHaveTextContent('正在学');
    const card = await screen.findByLabelText('课堂内容');
    expect(within(card).getByRole('heading', { name: '视觉语言' })).toBeTruthy();
    expect(card.textContent).not.toMatch(/评测未记录|学到什么|原始对话/);
    expect(screen.getByText('已学 2 小节，含 0 条支线')).toBeTruthy();
  });

  it('shows a lesson summary when a point is hovered', async () => {
    stub();
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-course-map]')).toBeTruthy());
    expect(document.querySelector('[data-point-tooltip]')).toBeNull();
    fireEvent.pointerEnter(document.querySelector('[data-section-node="lesson-1"]')!);
    const tip = await waitFor(() => {
      const el = document.querySelector('[data-point-tooltip]');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(tip).toHaveTextContent('第 1 节');
    expect(tip).toHaveTextContent('用湿婆舞王区分观察和解释。');
    fireEvent.pointerLeave(document.querySelector('[data-section-node="lesson-1"]')!);
    expect(document.querySelector('[data-point-tooltip]')).toBeNull();
  });

  it('puts the dock on the current lesson only; a past lesson offers the way back', async () => {
    stub();
    renderPage();
    const dock = await screen.findByText('懂了，下一讲');
    expect(dock).toBeTruthy();
    expect(screen.getByText('举个例子')).toBeTruthy();
    expect(screen.queryByText('连续讲解：关')).toBeNull();
    expect(screen.getByPlaceholderText('继续提问')).toBeTruthy();

    fireEvent.click(document.querySelector('[data-section-node="lesson-1"]')!);
    await screen.findByRole('heading', { name: '观看与描述' });
    expect(screen.queryByText('懂了，下一讲')).toBeNull();
    expect(screen.queryByPlaceholderText('继续提问')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '回到当前位置' }));
    await screen.findByText('懂了，下一讲');
  });

  it('shows no dock on a course that belongs to another learner', async () => {
    stub({ actions: { ...actionsView, canSelect: false } });
    renderPage();
    await screen.findByLabelText('课堂内容');
    await waitFor(() => expect(document.querySelector('[data-section-evidence]')).toHaveTextContent('视觉语言'));
    expect(screen.queryByText('懂了，下一讲')).toBeNull();
    expect(screen.queryByPlaceholderText('继续提问')).toBeNull();
  });

  it('stays in map mode after a next-step button', async () => {
    const fetchMock = stub();
    renderPage();
    fireEvent.click(await screen.findByText('懂了，下一讲'));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/runtime-board/courses/course_art/actions/t-continue',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(document.querySelector('[data-course-mode="map"]')).toBeTruthy();
    expect(document.querySelector('[data-course-mode="class"]')).toBeNull();
  });

  it('keeps a sent question on the card of the map, with the writing state, and stays in map mode', async () => {
    const fetchMock = stub();
    renderPage();
    fireEvent.change(await screen.findByPlaceholderText('继续提问'), { target: { value: '为什么要换基？' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    const card = await screen.findByLabelText('课堂内容');
    await waitFor(() => expect(within(card).getByText('为什么要换基？')).toBeTruthy());
    expect(card.querySelector('[data-course-writing]')).toBeTruthy();
    expect(document.querySelector('[data-course-mode="map"]')).toBeTruthy();
    const post = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/messages'));
    expect(JSON.parse(String((post![1] as RequestInit).body))).toMatchObject({ text: '为什么要换基？' });
  });

  it('leaves a lesson picked while a next-step is in flight selected when it is accepted', async () => {
    let release: () => void = () => {};
    stub({ actionGate: new Promise<void>((resolve) => (release = resolve)) });
    renderPage();
    fireEvent.click(await screen.findByText('懂了，下一讲'));
    fireEvent.click(document.querySelector('[data-section-node="lesson-1"]')!);
    await screen.findByRole('heading', { name: '观看与描述' });
    release();
    await waitFor(() => expect(screen.queryByText('懂了，下一讲')).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByRole('heading', { name: '观看与描述' })).toBeTruthy();
    expect(document.querySelector('[data-selected-label]')).toHaveTextContent('第 1 节');
  });

  it('marks the selected lesson with a ring and its number, apart from the progress ring', async () => {
    stub();
    renderPage();
    await screen.findByLabelText('课堂内容');
    expect(document.querySelector('[data-map-selected-ring]')).toBeNull();
    expect(document.querySelector('[data-selected-label]')).toBeNull();
    fireEvent.click(document.querySelector('[data-section-node="lesson-1"]')!);
    await screen.findByRole('heading', { name: '观看与描述' });
    expect(document.querySelectorAll('[data-map-selected-ring]').length).toBe(1);
    expect(document.querySelector('[data-selected-label]')).toHaveTextContent('第 1 节');
    expect(document.querySelector('[data-current-label]')).toHaveTextContent('第 2 节');
  });

  it('centres the selected lesson in the part of the canvas the card does not cover', async () => {
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1400 });
    try {
      stub();
      renderPage();
      await screen.findByLabelText('课堂内容');
      fireEvent.click(document.querySelector('[data-section-node="lesson-1"]')!);
      await screen.findByRole('heading', { name: '观看与描述' });
      const layer = document.querySelector('[data-map-layer]') as HTMLElement;
      const shift = Number(/translate\((-?[\d.]+)px/.exec(layer.style.transform)![1]);
      const node = document.querySelector('[data-section-node="lesson-1"]') as HTMLElement;
      const centre = shift + parseFloat(node.style.left) + 10;
      expect(centre).toBeCloseTo((1400 - 596) / 2, 0);
    } finally {
      if (width) Object.defineProperty(HTMLElement.prototype, 'clientWidth', width);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
    }
  });

  it('draws a hover ring and a preview with the lesson number and summary on any point', async () => {
    stub();
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-course-map]')).toBeTruthy());
    fireEvent.pointerEnter(document.querySelector('[data-section-node="lesson-1"]')!);
    await waitFor(() => expect(document.querySelector('[data-map-hover-ring]')).toBeTruthy());
    fireEvent.pointerLeave(document.querySelector('[data-section-node="lesson-1"]')!);
    expect(document.querySelector('[data-map-hover-ring]')).toBeNull();
  });
});

describe('CourseDetailPage class mode', () => {
  it('shows a sent question at once and the dock at the foot', async () => {
    stub();
    renderPage();
    await screen.findByText('构图决定视线的去向。');
    fireEvent.change(screen.getByPlaceholderText('继续提问'), { target: { value: '为什么要换基？' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByText('为什么要换基？')).toBeTruthy();
    expect(document.querySelector('[data-course-writing]')).toBeTruthy();
  });

  it('says where a choice was already made when the other entry got there first', async () => {
    stub({
      actionResponse: { status: 409, body: { status: 'stale', selectedLabel: '继续下一讲', selectedVia: 'telegram' } },
    });
    renderPage();
    fireEvent.click(await screen.findByText('举个例子'));
    expect(await screen.findByText('已经在 Telegram 上选了：继续下一讲')).toBeTruthy();
    expect(document.querySelector('[data-course-mode="class"]')).toBeTruthy();
  });

  it('scrolls to a lesson from the strip without leaving class mode', async () => {
    stub();
    renderPage();
    await screen.findByText('构图决定视线的去向。');
    const target = document.querySelector('[data-section-divider="lesson-1"]') as HTMLElement;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    fireEvent.click(document.querySelector('[data-strip-node="lesson-1"]')!);
    await waitFor(() => expect(scroll).toHaveBeenCalled());
    expect(document.querySelector('[data-course-mode="class"]')).toBeTruthy();
  });

  it('keeps a lesson asked for before the conversation loads and scrolls to it afterwards', async () => {
    let release: () => void = () => {};
    stub({ streamGate: new Promise<void>((resolve) => (release = resolve)) });
    const scrolled: Array<string | undefined> = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.dataset.sectionDivider);
    };
    try {
      renderPage();
      await waitFor(() => expect(document.querySelector('[data-strip-node="lesson-1"]')).toBeTruthy());
      fireEvent.click(document.querySelector('[data-strip-node="lesson-1"]')!);
      expect(document.querySelector('[data-section-divider]')).toBeNull();
      release();
      await screen.findByText('构图决定视线的去向。');
      await waitFor(() => expect(scrolled).toContain('lesson-1'));
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it('shows the spoken script of a voice reply as text', async () => {
    stub();
    const mock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const base = mock.getMockImplementation()!;
    mock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/stream')) {
        const items = streamItems.map((item) =>
          item.id === 'r2'
            ? {
                ...item,
                voiceScene: [
                  { speaker: '甲', text: '先看构图。' },
                  { speaker: '乙', text: '再看焦点。' },
                ],
              }
            : item,
        );
        return {
          ok: true,
          status: 200,
          json: async () => ({ courseKey: 'course_art', items, cursor: 'c1', hasMore: false, readErrors: [] }),
        } as Response;
      }
      return (base as (...args: unknown[]) => Promise<Response>)(input, init);
    });
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-course-voice-script]')).toBeTruthy());
    const script = document.querySelector('[data-course-voice-script]')!;
    expect(script).toHaveTextContent('甲');
    expect(script).toHaveTextContent('再看焦点。');
  });

  it('opens the course information in a panel, not on the page', async () => {
    stub();
    renderPage();
    await screen.findByText('构图决定视线的去向。');
    expect(screen.queryByText('用有依据的语言分析真实艺术作品。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '关于这门课' }));
    expect(await screen.findByText('用有依据的语言分析真实艺术作品。')).toBeTruthy();
    expect(screen.getByText('每次约 10 分钟')).toBeTruthy();
  });
});

describe('CourseDetailPage landing in class mode', () => {
  it('lands at the end after the top switch even when a lesson was asked for before', async () => {
    stub();
    renderPage();
    await screen.findByText('构图决定视线的去向。');
    const first = document.querySelector('[data-section-divider="lesson-1"]') as HTMLElement;
    const scroll = vi.fn();
    first.scrollIntoView = scroll;
    fireEvent.click(document.querySelector('[data-strip-node="lesson-1"]')!);
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: '地图' }));
    await waitFor(() => expect(document.querySelector('[data-course-mode="map"]')).toBeTruthy());
    const seen: Array<string | undefined> = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      seen.push(this.dataset.sectionDivider);
    };
    try {
      fireEvent.click(screen.getByRole('button', { name: '上课' }));
      await screen.findByText('构图决定视线的去向。');
      expect(seen).toEqual([]);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it('keeps a figure that failed to load as a quiet row with the open link, without a stand-in caption', async () => {
    stub();
    renderPage();
    await screen.findByText('构图决定视线的去向。');
    fireEvent.error(document.querySelector('[data-course-figure] img')!);
    const failed = document.querySelector('[data-figure-failed]')!;
    expect(failed.querySelector('img')).toBeNull();
    expect(failed).toHaveTextContent('构图示意');
    expect(failed).toHaveTextContent('打开配图');
  });
});

describe('CourseDetailPage lesson card with images the tutor sent as files', () => {
  beforeEach(() => window.localStorage.setItem('pinejay.course-page-mode', 'map'));

  it('reads the image from the lesson session in the map card', async () => {
    const base = stub();
    const requested: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/sections/lesson-2'))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ...section,
            section: detail.sections[1],
            conversation: [
              {
                id: 'r-img',
                role: 'tutor',
                kind: 'chat',
                createdAt: '2026-08-01T10:00:00.000Z',
                text: '教材原图',
                files: [{ name: 'plate.png', kind: 'image' }],
              },
            ],
          }),
        } as Response;
      if (url.includes('/attachments/outbox/')) {
        requested.push(url);
        return new Response(new Blob(['png']), { status: 200 });
      }
      return (base as unknown as typeof fetch)(input, init);
    }) as unknown as typeof fetch;
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:plate');
    URL.revokeObjectURL = vi.fn();
    try {
      renderPage();
      const card = await screen.findByLabelText('课堂内容');
      await waitFor(() =>
        expect(card.querySelector('[data-course-sent-image] img')).toHaveAttribute('src', 'blob:plate'),
      );
      expect(requested).toEqual(['/api/runtime-board/sessions/s1/attachments/outbox/r-img/plate.png']);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });
});
