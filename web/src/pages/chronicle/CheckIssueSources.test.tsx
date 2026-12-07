import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckIssue } from '../../hooks/useChronicleChecks';
import { webI18n } from '../../i18n';
import CheckIssuePage from './CheckIssuePage';
import type { FragmentView } from './statementRead';

const state = vi.hoisted(() => ({ issue: null as unknown }));

vi.mock('../../hooks/useChronicleChecks', async (importActual) => ({
  ...(await importActual<typeof import('../../hooks/useChronicleChecks')>()),
  useCheckIssue: () => ({ data: state.issue, loading: false, error: null, refresh: async () => {} }),
}));

const issue: CheckIssue = {
  id: 1381,
  requestType: 'contradiction',
  status: 'open',
  question: '示例岛行程的出发日期是 10 月 3 日还是 10 月 5 日？',
  context: null,
  fragmentIds: [752],
  entities: [],
  events: [],
  targets: [],
  createdAt: '2026-10-24T03:00:00Z',
  statusChangedAt: null,
  resolutionNote: null,
  revision: 'a'.repeat(64),
  adjudication: 'user',
  suggestion: null,
  currentValues: [],
  askedCount: 0,
  answerRevision: null,
  lastAskedAt: null,
  nextAskAfter: null,
  answers: [],
  view: null,
  answer: null,
  finding: null,
};

function fragmentView(rawText: string): FragmentView {
  return {
    view: 'fragment',
    draft: null,
    fragment: {
      id: 752,
      raw_text: rawText,
      said_at: '2026-10-01',
      created_at: '2026-10-01T12:00:00Z',
      source_message_ids: '["m752"]',
      is_self: 1,
      is_hearsay: 0,
      is_archival: 0,
      is_ai_generated: 0,
      statement_status: 'extracted',
      statement_note: null,
    },
    source: { documents: [] },
    statements: [],
    references: [],
  };
}

function respond(status: number, body: unknown): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
}

function show() {
  render(
    <MemoryRouter initialEntries={['/m/chronicle/clarifications/1381']}>
      <Routes>
        <Route path="/m/chronicle/clarifications/:id" element={<CheckIssuePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const sourceSection = () => screen.getByRole('heading', { name: '原文' }).closest('section') as HTMLElement;
const fragmentLink = () => within(sourceSection()).getByRole('link', { name: '打开完整片段' });

beforeEach(async () => {
  await webI18n.changeLanguage('zh-CN');
  state.issue = issue;
});
afterEach(() => vi.restoreAllMocks());

describe('the source text on a clarification request page', () => {
  it('quotes the opening of each source fragment next to its link', async () => {
    globalThis.fetch = vi.fn(() =>
      respond(200, { ok: true, payload: fragmentView('3 号那班太早了，我改到 5 号了。') }),
    ) as unknown as typeof fetch;
    show();
    expect(await within(sourceSection()).findByText('“3 号那班太早了，我改到 5 号了。”')).toBeInTheDocument();
    expect(within(sourceSection()).getByText('2026-10-01')).toBeInTheDocument();
    expect(fragmentLink()).toHaveAttribute('href', '/m/chronicle/fragment/752');
  });

  it('says the source text is being read while the fragment is on its way', async () => {
    globalThis.fetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    show();
    expect(within(sourceSection()).getByRole('status', { name: '正在读取原文证据' })).toBeInTheDocument();
    expect(fragmentLink()).toBeInTheDocument();
  });

  it('gives the reason when the fragment cannot be read and reads it again on retry', async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(() => {
      calls += 1;
      return calls === 1
        ? respond(404, { ok: false, code: 'CHRONICLE_NOT_FOUND', error: 'fragment 752 not found' })
        : respond(200, { ok: true, payload: fragmentView('3 号那班太早了，我改到 5 号了。') });
    }) as unknown as typeof fetch;
    show();
    expect(await within(sourceSection()).findByText('原文读取失败：fragment 752 not found')).toBeInTheDocument();
    expect(fragmentLink()).toBeInTheDocument();
    await userEvent.setup().click(within(sourceSection()).getByRole('button', { name: '重试' }));
    await waitFor(() =>
      expect(within(sourceSection()).getByText('“3 号那班太早了，我改到 5 号了。”')).toBeInTheDocument(),
    );
  });

  it('says there is no text when the fragment body is blank, keeping the link', async () => {
    globalThis.fetch = vi.fn(() =>
      respond(200, { ok: true, payload: fragmentView('  \n ') }),
    ) as unknown as typeof fetch;
    show();
    expect(await within(sourceSection()).findByText('2026-10-01')).toBeInTheDocument();
    expect(within(sourceSection()).getByText('无')).toBeInTheDocument();
    expect(fragmentLink()).toBeInTheDocument();
  });
});
