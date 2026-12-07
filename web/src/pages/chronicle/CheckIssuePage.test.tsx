import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckIssue } from '../../hooks/useChronicleChecks';
import { webI18n } from '../../i18n';
import CheckIssuePage from './CheckIssuePage';
import { clarificationHref, IssueOriginProvider, useIssueLinkState } from './checkShared';

const state = vi.hoisted(() => ({ issue: null as unknown }));
const posted = vi.hoisted(() => vi.fn(async () => ({ ok: true })));

vi.mock('./checkActions', async (importActual) => ({
  ...(await importActual<typeof import('./checkActions')>()),
  postCheckAction: posted,
}));

vi.mock('../../hooks/useChronicleChecks', async (importActual) => ({
  ...(await importActual<typeof import('../../hooks/useChronicleChecks')>()),
  useCheckIssue: () => ({ data: state.issue, loading: false, error: null, refresh: async () => {} }),
}));
vi.mock('../../hooks/useChronicleQuery', async (importActual) => ({
  ...(await importActual<typeof import('../../hooks/useChronicleQuery')>()),
  useChronicleQuery: () => ({ payload: null, loading: false, error: null, refresh: async () => {} }),
}));

const issue: CheckIssue = {
  id: 18,
  requestType: 'correction_target',
  status: 'open',
  question: '核查发现陈述 #587「示例丈是示例红的丈夫」可能有误。这条是否需要改？',
  context: JSON.stringify({ finding_case_id: 4, statement_id: 587 }),
  fragmentIds: [],
  entities: [
    { id: 44, label: '示例丈', sub: '示例丈', type: 'person' },
    { id: 5, label: '示例红', sub: '大姑', type: 'person' },
  ],
  events: [],
  targets: [],
  createdAt: '2026-10-08T06:39:00Z',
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
  finding: {
    statement: { id: 587, content: '示例丈是示例红的丈夫', excerpt: '邀请示例丈、大姑示例红' },
    judgments: [
      { role: 'first', model: 'claude', verdict: 'fix', reason: '原文只并列了两人。' },
      { role: 'review', model: 'codex', verdict: 'agree', reason: '称谓推得出，原话没说。' },
    ],
  },
};

function Origin() {
  return (
    <IssueOriginProvider label="示例丈">
      <OriginLink />
    </IssueOriginProvider>
  );
}
function OriginLink() {
  return (
    <Link to={clarificationHref(18)} state={useIssueLinkState()}>
      去回答
    </Link>
  );
}

function show(entry: string | { pathname: string; search?: string; state?: unknown }) {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/m/chronicle/entity/:id" element={<Origin />} />
        <Route path="/m/chronicle/clarifications/:id" element={<CheckIssuePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const backLink = () => document.querySelector('[data-back-link]') as HTMLAnchorElement;

beforeEach(async () => {
  await webI18n.changeLanguage('zh-CN');
  state.issue = issue;
});
afterEach(() => vi.clearAllMocks());

const templateView = {
  requestId: 18,
  source: 'template',
  fallback: 'none',
  status: 'ready',
  category: 'unsupported',
  customLabel: null,
  customReason: null,
  objectTitle: '示例丈是示例红的丈夫',
  tendency: null,
  blocks: [
    { kind: 'question', text: '这条陈述对吗？', objectTitle: '示例丈是示例红的丈夫', copy: 'statement' },
    {
      kind: 'choice',
      id: 'main',
      multiple: false,
      recommended: null,
      options: [
        {
          id: 'confirm',
          label: '确认这条陈述',
          consequence: '',
          copy: 'confirm',
          basis: null,
          steps: [{ op: 'confirm', statement: 587 }],
          opens: null,
          confirmable: true,
          error: null,
        },
      ],
    },
    { kind: 'quote', fragmentId: 12, excerpt: '邀请示例丈、大姑示例红', highlights: ['示例丈'] },
  ],
  dropped: [],
  error: null,
  model: null,
  generatedAt: null,
  basis: null,
} as unknown as CheckIssue['view'];

describe('a clarification request page', () => {
  it('renders the view: category tag, question, options and the quoted source with its words marked', () => {
    state.issue = { ...issue, view: templateView };
    show('/m/chronicle/clarifications/18');
    expect(screen.getByText('陈述和原文对不上')).toBeInTheDocument();
    expect(screen.getByText('这条陈述对吗？')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /确认这条陈述/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: '原文' })).toBeInTheDocument();
    expect(screen.getByText('示例丈', { selector: 'span.font-semibold' })).toBeInTheDocument();
  });

  it('once answered, says when and what, and offers to undo the change', () => {
    state.issue = {
      ...issue,
      status: 'resolved',
      view: templateView,
      answers: [
        {
          id: 3,
          choice: 'option',
          input: null,
          plan: { label: '确认这条陈述' },
          state: 'applied',
          error: null,
          result: null,
          createdAt: '2026-11-29T01:00:00Z',
          appliedAt: '2026-11-29T01:00:00Z',
          undoneAt: null,
        },
      ],
    };
    show('/m/chronicle/clarifications/18');
    expect(screen.getByText('已解决')).toBeInTheDocument();
    expect(screen.getAllByText(/你在 .* 回答：确认这条陈述/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '撤销这次修改' })).toBeInTheDocument();
    expect(screen.queryByText('你的回答')).not.toBeInTheDocument();
  });

  it('after the user undoes a system correction, stays a closed record of what changed and offers to ask again', async () => {
    state.issue = {
      ...issue,
      status: 'dismissed',
      view: templateView,
      answers: [
        {
          id: 4,
          choice: 'autofix',
          input: { suspect: 9 },
          plan: { text: '系统自动修正：原文没有这层意思', steps: [] },
          state: 'undone',
          error: null,
          result: {
            lines: [
              { kind: 'retract', text: '示例丈是示例红的丈夫' },
              { kind: 'add', text: '这次没有提到亲属关系' },
            ],
          },
          createdAt: '2026-11-29T01:00:00Z',
          appliedAt: '2026-11-29T01:00:00Z',
          undoneAt: '2026-11-29T02:00:00Z',
        },
      ],
    };
    show('/m/chronicle/clarifications/18');
    expect(screen.getByText('已撤销自动修正')).toBeInTheDocument();
    expect(screen.getByText('系统自动修正')).toBeInTheDocument();
    expect(screen.queryByText(/你回答/)).not.toBeInTheDocument();
    expect(screen.getByText('这次没有提到亲属关系')).toBeInTheDocument();
    expect(screen.getByText('你撤销了这次修改')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '撤销这次修改' })).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: '重新核对' }));
    expect(posted).toHaveBeenCalledWith('issues/18/reopen', {}, expect.any(String));
  });

  it('shows the checked statement and, under its history, each model’s verdict', () => {
    show('/m/chronicle/clarifications/18');
    expect(screen.getByRole('heading', { level: 1, name: '示例丈是示例红的丈夫' })).toBeInTheDocument();
    expect(screen.queryByText('谁查的')).not.toBeInTheDocument();
    expect(screen.getByText('第一个模型查证：应改正')).toBeInTheDocument();
    expect(screen.getByText('第二个模型复核：同意')).toBeInTheDocument();
  });

  it('returns to the page it was opened from, named after that page', async () => {
    show('/m/chronicle/entity/44');
    await userEvent.setup().click(screen.getByRole('link', { name: '去回答' }));
    expect(backLink()).toHaveTextContent('示例丈');
    expect(backLink()).toHaveAttribute('href', '/m/chronicle/entity/44');
  });

  it('returns to the request list when opened without an origin', () => {
    show('/m/chronicle/clarifications/18');
    expect(backLink()).toHaveTextContent('系统核查');
    expect(backLink()).toHaveAttribute('href', '/m/chronicle/clarifications');
  });

  it('ignores an origin outside the panel', () => {
    show({
      pathname: '/m/chronicle/clarifications/18',
      state: { issueFrom: { to: 'https://example.org/', label: 'x' } },
    });
    expect(backLink()).toHaveAttribute('href', '/m/chronicle/clarifications');
  });
});
