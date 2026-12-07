import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChronicleCheckView,
  ChronicleCheckViewBlock,
  ChronicleCheckViewOption,
} from '../../../../src/shared/contracts/shared/chronicle-wire';
import type { CheckAnswerRecord, CheckIssue } from '../../hooks/useChronicleChecks';
import { webI18n } from '../../i18n';
import { CheckIssueAnswer, SideFindings, UndoAnswer } from './CheckIssueAnswer';

const post = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({}) as Record<string, unknown>));
vi.mock('./checkActions', async (importActual) => ({
  ...(await importActual<typeof import('./checkActions')>()),
  postCheckAction: post,
}));
vi.mock('../../hooks/useChronicleQuery', async (importActual) => ({
  ...(await importActual<typeof import('../../hooks/useChronicleQuery')>()),
  useChronicleQuery: (path: string | null) => ({
    payload:
      path && path.includes('q=%E7%A4%BA%E4%BE%8B')
        ? { columns: ['id', 'display_name', 'type'], rows: [{ id: 90, display_name: '示例新', type: 'person' }] }
        : null,
    loading: false,
    error: null,
    refresh: async () => {},
  }),
}));

const REV = 'b'.repeat(64);
const base: CheckIssue = {
  id: 7,
  requestType: 'correction_target',
  status: 'open',
  question: 'q',
  context: null,
  fragmentIds: [],
  entities: [],
  events: [],
  targets: [],
  createdAt: '2026-11-20T06:00:00Z',
  statusChangedAt: null,
  resolutionNote: null,
  revision: REV,
  adjudication: 'user',
  suggestion: null,
  currentValues: [],
  askedCount: 1,
  answerRevision: REV,
  lastAskedAt: null,
  nextAskAfter: null,
  answers: [],
  view: null,
  answer: null,
  finding: null,
};

const option = (o: Partial<ChronicleCheckViewOption> & { id: string }): ChronicleCheckViewOption => ({
  label: o.id,
  consequence: '',
  basis: null,
  steps: null,
  opens: null,
  confirmable: false,
  error: null,
  ...o,
});

function view(blocks: ChronicleCheckViewBlock[], over: Partial<ChronicleCheckView> = {}): ChronicleCheckView {
  return {
    requestId: 7,
    source: 'generated',
    fallback: null,
    status: 'ready',
    category: 'wrong_holder',
    customLabel: null,
    customReason: null,
    objectTitle: '示例午认为结尾太仓促',
    tendency: null,
    blocks,
    dropped: [],
    error: null,
    model: 'claude',
    generatedAt: null,
    basis: 'x',
    ...over,
  };
}

const generated = view([
  { kind: 'question', text: '这句话是谁的看法？', objectTitle: '示例午认为结尾太仓促' },
  {
    kind: 'choice',
    id: 'main',
    multiple: false,
    recommended: 'a',
    options: [
      option({
        id: 'a',
        label: '我自己的看法',
        consequence: '选这个会把说话人改成你',
        basis: { text: '这是你写的笔记', evidence: [{ fragmentId: 12, quote: '说实话' }] },
        steps: [{ op: 'rewrite', statement: 3, set: { holder_id: 1 } }],
        confirmable: true,
      }),
      option({ id: 'b', label: '别人的看法', consequence: '选这个会出现搜索', opens: 'who' }),
      option({ id: 'c', label: '越界的', consequence: '不能用', steps: [], error: 'CHECK_PLAN_INVALID: step 0' }),
    ],
  },
  {
    kind: 'entity-picker',
    id: 'who',
    multiple: true,
    types: ['person'],
    allowCreate: true,
    recommended: [
      {
        entity: { id: 4, name: '示例癸', type: 'person' },
        reason: '原文点名',
        evidence: [{ fragmentId: 12, quote: '示例癸' }],
      },
    ],
    target: { statements: [3], role: 'holder' },
  },
  { kind: 'change-list', option: 'a', lines: [{ kind: 'rewrite', text: '示例午认为…', to: '我认为…', step: 0 }] },
  {
    kind: 'side-finding',
    title: '这几份档案可能是同一个人',
    detail: '名字相近',
    entities: [{ id: 5, name: '示例丙的读书会', type: 'group', statements: 8 }],
    statements: [],
    settled: null,
  },
]);

const groupTemplate = view(
  [
    { kind: 'question', text: 'x', objectTitle: '示例巳小组', copy: 'group' },
    {
      kind: 'choice',
      id: 'main',
      multiple: false,
      recommended: 'rows',
      options: [
        option({ id: 'rows', label: '逐条定', consequence: '', copy: 'rows', params: { n: '2' }, opens: 'rows' }),
        option({ id: 'write', label: '我来写', consequence: '', copy: 'write', opens: 'write' }),
        option({
          id: 'unsure',
          label: '我也不清楚',
          consequence: '',
          copy: 'groupUnsure',
          steps: [{ op: 'close', how: 'unknown' }],
          confirmable: true,
        }),
      ],
    },
    {
      kind: 'per-statement',
      id: 'rows',
      role: 'any',
      rows: [
        {
          statementId: 51,
          content: '示例巳小组说只能摆 6 个展台',
          current: { id: 9, name: '示例巳小组', type: 'group' },
          candidates: [{ id: 3, name: '示例巳', type: 'person' }],
          suggested: null,
          allow: ['unknown', 'retract'],
        },
        {
          statementId: 52,
          content: '示例巳小组打算换到二楼活动室',
          current: { id: 9, name: '示例巳小组', type: 'group' },
          candidates: [{ id: 3, name: '示例巳', type: 'person' }],
          suggested: null,
          allow: ['retract'],
        },
      ],
      retract: [53],
    },
    { kind: 'followup', id: 'write', question: '写下你知道的', why: null, answers: [], copy: 'write' },
  ],
  { source: 'template', fallback: 'stale', category: 'group', objectTitle: '示例巳小组' },
);

function show(issue: CheckIssue) {
  return render(
    <MemoryRouter>
      <CheckIssueAnswer issue={issue} refresh={async () => {}} />
      <SideFindings issue={issue} refresh={async () => {}} />
    </MemoryRouter>,
  );
}

const answer = (over: Partial<CheckAnswerRecord>): CheckAnswerRecord => ({
  id: 30,
  choice: 'pick',
  input: null,
  plan: null,
  state: 'preview',
  error: null,
  result: null,
  createdAt: '2026-11-29T00:00:00Z',
  appliedAt: null,
  undoneAt: null,
  ...over,
});

beforeEach(async () => {
  await webI18n.changeLanguage('zh-CN');
});
afterEach(() => vi.clearAllMocks());

describe('the answer area renders the view, block by block', () => {
  it('shows the question, options with what they do and their basis, and the Host change list of the chosen one', () => {
    show({ ...base, view: generated });
    expect(screen.getByText('这句话是谁的看法？')).toBeInTheDocument();
    expect(screen.getByText('选这个会把说话人改成你')).toBeInTheDocument();
    expect(screen.getByText('依据：这是你写的笔记')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '看原文' })).toHaveAttribute('href', '/m/chronicle/fragment/12');
    const list = document.querySelector('[data-change-list]') as HTMLElement;
    expect(within(list).getByText('系统会这样改')).toBeInTheDocument();
    expect(within(list).getByText('示例午认为… 改为 我认为…')).toBeInTheDocument();
    expect(screen.getByText('这一步没拼出来：CHECK_PLAN_INVALID: step 0')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /越界的/ })).toBeDisabled();
  });

  it('confirms an option with a plan: the Host dry-runs it, then the page writes the shown changes', async () => {
    post.mockResolvedValueOnce({ answerId: 31, state: 'preview' }).mockResolvedValueOnce({ state: 'applied' });
    show({ ...base, view: generated });
    await userEvent.setup().click(screen.getByRole('button', { name: '确认修改' }));
    expect(post).toHaveBeenNthCalledWith(
      1,
      'issues/7/choose',
      { revision: REV, choice: { kind: 'option', source: 'generated', option: 'a' } },
      expect.any(String),
    );
    expect(post).toHaveBeenNthCalledWith(2, 'issues/7/apply-draft', { answerId: 31 }, expect.any(String));
  });

  it('picks people from the recommendations and from search, and sends the picks, not a plan', async () => {
    show({ ...base, view: generated });
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: /别人的看法/ }));
    const see = screen.getByRole('button', { name: '看改动' });
    expect(see).toBeDisabled();
    expect(screen.getByText('依据：原文点名')).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /示例癸/ }));
    await user.type(screen.getByRole('searchbox', { name: '搜索人物、集合、机构' }), '示例');
    await user.click(screen.getByRole('button', { name: /示例新/ }));
    await user.click(screen.getByRole('button', { name: '新建人物' }));
    await user.type(screen.getByRole('textbox', { name: '新建人物' }), '示例宇');
    await user.click(screen.getByRole('button', { name: '添加' }));
    await user.click(see);
    expect(post).toHaveBeenCalledWith(
      'issues/7/choose',
      {
        revision: REV,
        choice: {
          kind: 'pick',
          source: 'generated',
          block: 'who',
          picks: [{ id: 4 }, { id: 90 }, { new: { name: '示例宇', type: 'person' } }],
        },
      },
      expect.any(String),
    );
  });

  it('choosing another option sets an earlier preview aside', async () => {
    const preview = answer({
      input: { kind: 'pick', block: 'who' },
      plan: { planLines: [{ kind: 'rewrite', text: '旧', to: '新', step: 0 }], label: '选了 示例癸' },
    });
    show({ ...base, view: generated, answers: [preview] });
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: /别人的看法/ }));
    expect(screen.queryByText('旧 改为 新')).not.toBeInTheDocument();
  });

  it('keeps a preview open when the page comes back to it, then confirms', async () => {
    const preview = answer({
      input: { kind: 'option', option: 'b' },
      plan: { planLines: [{ kind: 'rewrite', text: '旧', to: '新', step: 0 }] },
    });
    show({ ...base, view: generated, answers: [preview] });
    expect(screen.getByText('旧 改为 新')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '确认修改' }));
    expect(post).toHaveBeenCalledWith('issues/7/apply-draft', { answerId: 30 }, expect.any(String));
    await user.click(screen.getByRole('button', { name: '再改改' }));
    expect(screen.getByRole('checkbox', { name: /示例癸/ })).toBeInTheDocument();
  });

  it('previews each group row selection, then offers to confirm the shown changes', async () => {
    const issue = { ...base, view: groupTemplate };
    const page = show(issue);
    expect(screen.getByText('这页的内容已经变了，正在重新整理')).toBeInTheDocument();
    const groupQuestion = '「示例巳小组」说的话和' + '做的事，记在谁名下？';
    expect(screen.getByText(groupQuestion)).toBeInTheDocument();
    expect(screen.getByText('选这个会列出 2 条，每条选记在谁名下')).toBeInTheDocument();
    const user = userEvent.setup();
    const see = screen.getByRole('button', { name: '看改动' });
    expect(see).toBeDisabled();
    expect(screen.getByText('已定 0 / 2')).toBeInTheDocument();
    const rows = document.querySelectorAll('[data-row]');
    await user.click(within(rows[0] as HTMLElement).getByRole('button'));
    await user.click(await screen.findByRole('menuitemradio', { name: '不知道是谁说的' }));
    await user.click(within(rows[1] as HTMLElement).getByRole('button'));
    expect(screen.queryByRole('menuitemradio', { name: '不知道是谁说的' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('menuitemradio', { name: '示例巳' }));
    expect(screen.getByText('已定 2 / 2')).toBeInTheDocument();
    expect(see).toBeEnabled();
    await user.click(see);
    expect(post).toHaveBeenCalledWith(
      'issues/7/choose',
      {
        revision: REV,
        choice: { kind: 'rows', source: 'template', block: 'rows', picks: { '51': 'unknown', '52': 3 } },
      },
      expect.any(String),
    );
    expect(post).toHaveBeenCalledTimes(1);
    page.unmount();
    show({
      ...issue,
      answers: [answer({ plan: { planLines: [{ kind: 'rewrite', text: '旧', to: '新', step: 0 }] } })],
    });
    expect(screen.getByText('旧 改为 新')).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: '确认修改' });
    expect(confirm).toBeEnabled();
  });

  it('a written answer is drafted, and the page says so while it waits', async () => {
    show({ ...base, view: groupTemplate });
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: /都不对，我来写/ }));
    await user.type(screen.getByRole('textbox'), '就是示例巳和示例屿两个人');
    await user.click(screen.getByRole('button', { name: '看改动' }));
    expect(post).toHaveBeenCalledWith(
      'issues/7/choose',
      { revision: REV, choice: { kind: 'rewrite', text: '就是示例巳和示例屿两个人' } },
      expect.any(String),
    );
  });

  it('ignores an answer left drafting by the old path; the page answers as usual', () => {
    show({
      ...base,
      view: groupTemplate,
      answers: [answer({ choice: 'rewrite', state: 'drafting', plan: { text: '写的' } })],
    });
    expect(screen.getByRole('button', { name: '看改动' })).toBeInTheDocument();
    expect(screen.queryByText('写的')).not.toBeInTheDocument();
  });

  it('a side finding is settled on its own card', async () => {
    show({ ...base, view: generated });
    expect(screen.getByText('顺带发现，单独确认，不算进上面的修改')).toBeInTheDocument();
    expect(screen.getByText('8 条陈述')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: '另开一条核对' }));
    expect(post).toHaveBeenCalledWith('issues/7/side-finding', { index: 0, action: 'open' }, expect.any(String));
  });

  it('undoes the latest answer as a whole', async () => {
    render(
      <MemoryRouter>
        <UndoAnswer issue={{ ...base, status: 'resolved' }} refresh={async () => {}} />
      </MemoryRouter>,
    );
    await userEvent.setup().click(screen.getByRole('button', { name: '撤销这次修改' }));
    expect(post).toHaveBeenCalledWith('issues/7/undo-answer', {}, expect.any(String));
  });

  it('shows nothing to answer once the request is handled', () => {
    show({ ...base, status: 'resolved', view: generated });
    expect(screen.queryByText('你的回答')).not.toBeInTheDocument();
  });
});
