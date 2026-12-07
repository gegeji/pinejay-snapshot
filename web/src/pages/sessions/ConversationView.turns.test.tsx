import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as agentTrace from './agentTrace';
import { webI18n } from '../../i18n';
import type {
  DrawerInboundMsg,
  DrawerOutboundMsg,
  SessionTurnView,
  TranscriptItemView,
} from '../../hooks/useSessionDetail';
import { ConversationView, type TurnHistoryState } from './ConversationView';

async function openDrawer(turn: HTMLElement, tab?: string): Promise<HTMLElement> {
  await userEvent.click(turn.querySelector('[data-process-toggle]')!);
  const drawer = document.querySelector<HTMLElement>('[data-turn-drawer]')!;
  if (tab) await userEvent.click(screen.getByRole('tab', { name: tab }));
  return document.querySelector<HTMLElement>('[data-turn-drawer]') ?? drawer;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await webI18n.changeLanguage('zh-CN');
});

const CALLS = 30;

function syntheticTurn(number: number): SessionTurnView {
  const id = `msg-${number}`;
  const at = (seconds: number) =>
    new Date(Date.UTC(2026, 9, 1, 8, 0, 0) + number * 600_000 + seconds * 1000).toISOString();
  const providerTurnId = `provider-${number}`;
  const items: TranscriptItemView[] = [
    {
      id: `${id}-prompt`,
      kind: 'other',
      timestamp: at(1),
      providerTurnId,
      semantic: {
        type: 'prompt_context',
        role: 'developer',
        sections: [
          ...(number === 38
            ? []
            : [{ kind: 'permissions' as const, title: '运行权限', text: 'Workspace write, network off.' }]),
          {
            kind: 'developer',
            title: '开发者指令',
            text: ['Read the source first.', ...(number % 5 === 0 ? ['Cite the fragment.'] : [])].join('\n'),
          },
        ],
      },
    },
    {
      id: `${id}-context`,
      kind: 'other',
      timestamp: at(2),
      providerTurnId,
      semantic: {
        type: 'turn_context',
        turnId: providerTurnId,
        cwd: '/workspace/agent',
        workspaceRoots: ['/workspace/agent'],
        currentDate: '2026-10-01',
        timezone: 'Etc/UTC',
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'workspace-write', network_access: false },
        permissionProfile: null,
        model: 'synthetic-model',
        reasoningEffort: number % 4 === 0 ? 'high' : 'medium',
        collaborationMode: 'default',
        realtimeActive: false,
        summaryMode: 'auto',
        data: {},
      },
    },
    {
      id: `${id}-envelope`,
      kind: 'user_message',
      timestamp: at(3),
      providerTurnId,
      text: `Synthetic question ${number}`,
      semantic: {
        type: 'message_envelope',
        role: 'user',
        messageId: id,
        source: 'synthetic:web',
        sender: 'Reader',
        messageTime: null,
        timezone: null,
      },
    },
    ...Array.from({ length: CALLS }, (_, call): TranscriptItemView => ({
      id: `${id}-call-${call}`,
      kind: 'tool_call',
      timestamp: at(4 + call),
      providerTurnId,
      tool: {
        name: 'exec_command',
        callId: `${id}-call-${call}`,
        arguments: JSON.stringify({ cmd: `echo step ${call}` }),
        output: `exit 0\nstep ${call}`,
        status: 'success',
      },
    })),
  ];
  const inbound: DrawerInboundMsg = {
    id,
    turn_id: `host-${number}`,
    seq: number,
    kind: 'chat',
    timestamp: at(0),
    status: 'completed',
    content: JSON.stringify({ text: `Synthetic question ${number}` }),
  };
  const reply: DrawerOutboundMsg = {
    id: `reply-${number}`,
    in_reply_to: id,
    timestamp: at(240),
    kind: 'chat',
    content: JSON.stringify({ text: `Synthetic answer ${number}` }),
  };
  return {
    number,
    inbound,
    outbound: [reply],
    mergedInto: null,
    trace: { items, omittedItems: 0, partial: false },
    usage: [
      {
        usageUuid: `usage-${number}`,
        createdAt: at(240),
        provider: 'codex',
        modelId: 'synthetic-model',
        tokensIn: 40_000,
        tokensOut: 1_200,
        cacheReadTokens: 32_000,
        cacheWriteTokens: null,
        newInputTokens: 8_000,
        reasoningTokens: 400,
        costUsd: 0.062,
        costEstimated: true,
      },
    ],
  };
}

const TOTAL = 40;
const PAGE = 10;
const allTurns = Array.from({ length: TOTAL }, (_, index) => syntheticTurn(index + 1));

function Reader({ initial, onLoad }: { initial: number; onLoad?: () => void }) {
  const [loaded, setLoaded] = useState(initial);
  const [loading, setLoading] = useState(false);
  const turns = allTurns.slice(TOTAL - loaded);
  const history: TurnHistoryState = {
    totalTurns: TOTAL,
    hasEarlier: loaded < TOTAL,
    loadingEarlier: loading,
    error: null,
    onLoadEarlier: () => {
      onLoad?.();
      setLoading(true);
      setTimeout(() => {
        setLoaded((value) => Math.min(TOTAL, value + PAGE));
        setLoading(false);
      }, 0);
    },
  };
  return (
    <div data-testid="scroller" style={{ overflowY: 'auto', height: '600px' }}>
      <ConversationView
        sessionId="sess-test"
        inbound={turns.map((turn) => turn.inbound)}
        outbound={turns.flatMap((turn) => turn.outbound)}
        processing={[]}
        transcript={{
          session: null,
          items: [],
          skipped: { encryptedReasoning: 0 },
          files: [],
          hasMore: false,
          nextCursor: null,
          readErrors: [],
        }}
        turnMeta={new Map(turns.map((turn) => [turn.inbound.id, turn]))}
        history={history}
      />
    </div>
  );
}

describe('unbound records by time', () => {
  const unbound = (id: string, at: string): TranscriptItemView => ({
    id,
    kind: 'other',
    timestamp: at,
    semantic: { type: 'context_compacted', data: {} },
  });
  function renderWith(turns: SessionTurnView[], records: TranscriptItemView[], hasEarlier: boolean) {
    return render(
      <ConversationView
        sessionId="sess-test"
        inbound={turns.map((turn) => turn.inbound)}
        outbound={[]}
        processing={[]}
        transcript={null}
        turnMeta={new Map(turns.map((turn) => [turn.inbound.id, turn]))}
        unboundTrace={records}
        history={{ totalTurns: 40, hasEarlier, loadingEarlier: false, error: null, onLoadEarlier: () => {} }}
      />,
    );
  }

  it('shows a record in the turn before it, and nothing at the bottom', () => {
    const turns = [syntheticTurn(10), syntheticTurn(11)];
    const between = unbound('between', new Date(Date.parse(turns[1].inbound.timestamp) - 1000).toISOString());
    const { container } = renderWith(turns, [between], true);
    expect(container.querySelector('[data-unbound-records]')).toBeNull();
  });

  it('keeps only a record older than the whole session at the bottom', () => {
    const turns = [syntheticTurn(10)];
    const before = unbound('before', '2026-01-01T00:00:00.000Z');
    expect(renderWith(turns, [before], true).container.querySelector('[data-unbound-records]')).toBeNull();
    const done = renderWith(turns, [before], false);
    expect(done.container.querySelector('[data-unbound-records]')).not.toBeNull();
  });
});

describe('turn-paged ConversationView', () => {
  it('shows every rendered turn with its own trace and only one control for earlier turns', async () => {
    const user = userEvent.setup();
    const { container } = render(<Reader initial={PAGE} />);
    const turns = container.querySelectorAll('[data-turn-id]');
    expect(turns).toHaveLength(PAGE);
    for (const turn of turns) {
      await user.click((turn as HTMLElement).querySelector('[data-process-toggle]')!);
      const drawer = document.querySelector<HTMLElement>('[data-turn-drawer]')!;
      expect(drawer).toHaveAttribute('data-turn-drawer-turn', (turn as HTMLElement).dataset.turnId);
      expect(drawer.querySelectorAll('[data-trace-call-id]').length).toBeGreaterThanOrEqual(CALLS);
    }
    expect(screen.queryByText('执行过程尚未加载')).not.toBeInTheDocument();
    expect(container.querySelectorAll('[data-load-earlier-turns]')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /加载更早对话|加载更早执行过程|加载这一轮/ })).not.toBeInTheDocument();
    const line = container.querySelector<HTMLElement>('[data-load-earlier-turns]')!;
    expect(line).toHaveTextContent('共 40 轮，已显示第 31 至 40 轮');
    expect(line).toHaveTextContent('加载更早的轮次');
    expect(line).not.toHaveTextContent('上滑');
  });

  it('does not load earlier turns when the history line scrolls into view', async () => {
    const observers: { callback: IntersectionObserverCallback; targets: Element[] }[] = [];
    class RecordingObserver {
      readonly targets: Element[] = [];
      constructor(readonly callback: IntersectionObserverCallback) {
        observers.push(this);
      }
      observe(target: Element) {
        this.targets.push(target);
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', RecordingObserver);
    const onLoad = vi.fn();
    const { container } = render(<Reader initial={PAGE} onLoad={onLoad} />);
    const line = container.querySelector<HTMLElement>('[data-load-earlier-turns]')!;
    for (const observer of observers) {
      act(() =>
        observer.callback(
          [{ isIntersecting: true, target: line, intersectionRatio: 1 } as unknown as IntersectionObserverEntry],
          observer as unknown as IntersectionObserver,
        ),
      );
    }
    act(() => {
      line.scrollIntoView?.();
      line.parentElement!.dispatchEvent(new Event('scroll', { bubbles: true }));
      screen.getByTestId('scroller').dispatchEvent(new Event('scroll'));
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    expect(observers.some((observer) => observer.targets.includes(line))).toBe(false);
    expect(onLoad).not.toHaveBeenCalled();
    expect(container.querySelectorAll('[data-turn-id]')).toHaveLength(PAGE);
  });

  it('says every turn is shown once the whole session is loaded, without offering more', () => {
    const { container } = render(<Reader initial={TOTAL} />);
    const line = container.querySelector<HTMLElement>('[data-load-earlier-turns]')!;
    expect(line).toHaveTextContent('共 40 轮，已全部显示');
    expect(line).toBeDisabled();
    expect(line.querySelector('[data-load-earlier-label]')).toBeNull();
  });

  it('loads earlier turns on click and keeps the first visible turn in place', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroller = document.querySelector<HTMLElement>('[data-testid="scroller"]');
      const entries = [...document.querySelectorAll<HTMLElement>('[data-ledger-key]')];
      const index = entries.indexOf(this);
      const top = index >= 0 ? 40 + index * 100 - (scroller?.scrollTop ?? 0) : 0;
      return {
        top,
        bottom: index >= 0 ? top + 100 : 600,
        left: 0,
        right: 0,
        width: 0,
        height: 100,
        x: 0,
        y: top,
        toJSON: () => ({}),
      };
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'scroller' ? 10_000 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'scroller' ? 600 : 0;
    });
    const user = userEvent.setup();
    const onLoad = vi.fn();
    const { container } = render(<Reader initial={PAGE} onLoad={onLoad} />);
    const scroller = screen.getByTestId('scroller');
    const firstBefore = container.querySelector<HTMLElement>('[data-ledger-key]')!;
    expect(firstBefore.dataset.ledgerKey).toBe('turn:msg-31');
    const topBefore = firstBefore.getBoundingClientRect().top;

    expect(onLoad).not.toHaveBeenCalled();
    await user.click(container.querySelector('[data-load-earlier-turns]')!);
    await waitFor(() => expect(container.querySelectorAll('[data-turn-id]')).toHaveLength(PAGE * 2), {
      timeout: 5000,
    });

    expect(onLoad).toHaveBeenCalledTimes(1);
    const anchor = container.querySelector<HTMLElement>('[data-ledger-key="turn:msg-31"]')!;
    expect(anchor.getBoundingClientRect().top).toBe(topBefore);
    expect(scroller.scrollTop).toBe(PAGE * 100);
    expect(container.querySelector('[data-load-earlier-turns]')).toHaveTextContent('共 40 轮，已显示第 21 至 40 轮');
  });

  it('shows settings, usage and the prompt content open, with the previous value only where a setting changed', async () => {
    const { container } = render(<Reader initial={PAGE} />);
    const turn32 = container.querySelector<HTMLElement>('[data-turn-id="msg-32"]')!;
    const groups = (await openDrawer(turn32, '设置与用量')).querySelector<HTMLElement>('[data-turn-record-groups]')!;
    expect(groups.querySelectorAll('[data-record-group]')).toHaveLength(2);
    expect(within(groups).getByText('本轮设置')).toBeInTheDocument();
    expect(within(groups).getByText('上一轮是 synthetic-model，推理强度 中')).toBeInTheDocument();
    expect(within(groups).getByText('synthetic-model，推理强度 高')).toBeInTheDocument();
    expect(groups.querySelectorAll('[data-previous-value]')).toHaveLength(1);
    expect(groups.querySelector('[data-usage-row="input"]')).toHaveTextContent('40K token，缓存命中 32K');
    expect(groups.querySelector('[data-usage-row="cost"]')).toHaveTextContent('约 $0.06');
    expect(groups).not.toHaveTextContent('workspaceRoots');

    const turn35 = container.querySelector<HTMLElement>('[data-turn-id="msg-35"]')!;
    await userEvent.click(turn35.querySelector('[data-process-toggle]')!);
    await userEvent.click(screen.getByRole('tab', { name: '发给模型的内容' }));
    const content = document.querySelector<HTMLElement>('[data-record-group="model-content"]')!;
    expect(content).toHaveTextContent('Cite the fragment.');

    await act(() => webI18n.changeLanguage('ja'));
    await userEvent.click(screen.getByRole('tab', { name: '設定と使用量' }));
    expect(
      within(document.querySelector<HTMLElement>('[data-turn-drawer]')!).getByText('このターンの設定'),
    ).toBeInTheDocument();
  });

  it('reads the summary from the turn page usage, the same source as the usage table', async () => {
    const { container } = render(<Reader initial={PAGE} />);
    const turn = container.querySelector<HTMLElement>('[data-turn-id="msg-40"]')!;
    const tokens = turn.querySelector('[data-technical-chip="tokens"]')!;
    expect(tokens).toHaveTextContent('新输入 8k');
    expect(tokens).toHaveTextContent('缓存读取 32k');
    expect(tokens).toHaveTextContent('输出 1.2k');
    expect(turn.querySelector('[data-technical-chip="cost"]')).toHaveTextContent('约 $0.06');
    expect(turn.querySelector('[data-technical-chip="model"]')).toHaveTextContent('synthetic-model');
    const usage = (await openDrawer(turn, '设置与用量')).querySelector<HTMLElement>('[data-usage-split]')!;
    expect(usage.querySelector('[data-usage-row="input"]')).toHaveTextContent('40K token，缓存命中 32K');
    expect(usage.querySelector('[data-usage-row="output"]')).toHaveTextContent('1.2K token');
    expect(usage.querySelector('[data-usage-row="cost"]')).toHaveTextContent('约 $0.06');
  });

  it('opens the drawer from 本轮详情 onto the time line, and closes it again', async () => {
    const user = userEvent.setup();
    using traceBuilds = vi.spyOn(agentTrace, 'buildAgentTrace');
    const { container } = render(<Reader initial={PAGE} />);
    expect(traceBuilds).toHaveBeenCalled();
    traceBuilds.mockClear();
    const turn = container.querySelector<HTMLElement>('[data-turn-id="msg-40"]')!;
    expect(document.querySelector('[data-turn-drawer]')).toBeNull();
    const toggle = turn.querySelector<HTMLElement>('[data-process-toggle]')!;
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent('本轮详情');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(turn.querySelector('[data-turn-open]')).not.toBeNull();
    const drawer = document.querySelector<HTMLElement>('[data-turn-drawer]')!;
    expect(drawer.querySelector('[data-process-summary]')).toHaveTextContent('30 步，调用工具 30 次');
    const calls = drawer.querySelectorAll<HTMLElement>('[data-trace-call-id]');
    expect(calls).toHaveLength(CALLS);
    expect(calls[0]).toHaveTextContent('echo step 0');
    expect(drawer.querySelector('[data-process-step="turn_context"]')).toBeNull();
    expect(screen.getByRole('heading', { name: '第 40 轮' })).toBeInTheDocument();
    await user.click(document.querySelector('[data-turn-drawer-previous]')!);
    expect(screen.getByRole('heading', { name: '第 39 轮' })).toBeInTheDocument();
    expect(document.querySelector('[data-turn-drawer-next]')).not.toBeDisabled();
    await user.click(document.querySelector('[data-turn-drawer-close]')!);
    await waitFor(() => expect(document.querySelector('[data-turn-drawer]')).toBeNull());
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(traceBuilds).not.toHaveBeenCalled();
  });

  it('keeps the settings, usage and content blocks free of first-turn and sameness sentences', async () => {
    const { container } = render(<Reader initial={TOTAL} />);
    for (const id of ['msg-1', 'msg-2', 'msg-31']) {
      const turn = container.querySelector<HTMLElement>(`[data-turn-id="${id}"]`)!;
      await userEvent.click(turn.querySelector('[data-process-toggle]')!);
      await userEvent.click(screen.getByRole('tab', { name: '设置与用量' }));
      const groups = document.querySelector<HTMLElement>('[data-turn-record-groups]')!;
      expect(groups).not.toHaveTextContent('没有上一轮可比较');
      expect(groups).not.toHaveTextContent('与上一轮相同');
      expect(groups).not.toHaveTextContent('尚未加载');
    }
    await userEvent.click(container.querySelector('[data-turn-id="msg-1"] [data-process-toggle]')!);
    await userEvent.click(screen.getByRole('tab', { name: '设置与用量' }));
    expect(document.querySelector('[data-turn-drawer] [data-previous-value]')).toBeNull();
  });
});

describe('Claude provider turns', () => {
  function claudeTurn(
    number: number,
    options: {
      calls?: number;
      unavailable?: 'claude_unreadable' | 'claude_unattributed' | null;
      chronicleTools?: number;
    },
  ): SessionTurnView {
    const base = syntheticTurn(number);
    const source = 'claude:-workspace-agent/00000000-0000-4000-8000-000000000001.jsonl';
    const items: TranscriptItemView[] = Array.from({ length: options.calls ?? 0 }, (_, call) => ({
      id: `${source}:tool:toolu_${number}_${call}`,
      source,
      kind: 'tool_call',
      providerTurnId: `claude-prompt-${number}`,
      timestamp: base.inbound.timestamp,
      tool: {
        name: 'Bash',
        callId: `toolu_${number}_${call}`,
        arguments: JSON.stringify({ command: `echo claude ${call}` }),
        output: `claude output ${call}`,
        status: call === 1 ? 'failure' : 'success',
      },
    }));
    return {
      ...base,
      inbound: {
        ...base.inbound,
        turnEvidence: options.chronicleTools
          ? {
              turnId: base.inbound.turn_id!,
              messageId: base.inbound.id,
              modelId: 'synthetic-claude-model',
              toolCount: options.chronicleTools,
              tools: Array.from({ length: options.chronicleTools }, (_, call) => ({
                id: `chronicle-${number}-${call}`,
                name: `chronicle_tool_${call}`,
                startedAt: base.inbound.timestamp,
                input: { step: call },
                output: null,
                status: 'unknown' as const,
              })),
            }
          : undefined,
      },
      trace: { items, omittedItems: 0, partial: false, unavailable: options.unavailable ?? null },
      usage: base.usage.map((row) => ({ ...row, provider: 'claude', modelId: 'synthetic-claude-model' })),
    };
  }

  function renderTurns(turns: SessionTurnView[]) {
    return render(
      <ConversationView
        sessionId="sess-test"
        inbound={turns.map((turn) => turn.inbound)}
        outbound={turns.flatMap((turn) => turn.outbound)}
        processing={[]}
        transcript={null}
        turnMeta={new Map(turns.map((turn) => [turn.inbound.id, turn]))}
      />,
    );
  }

  async function expand(turn: HTMLElement): Promise<HTMLElement> {
    await userEvent.setup().click(turn.querySelector('[data-process-toggle]')!);
    return document.querySelector<HTMLElement>('[data-turn-drawer]')!;
  }

  it('shows the calls and results from the Claude record, not the Chronicle inputs', async () => {
    const { container } = renderTurns([claudeTurn(1, { calls: 3, chronicleTools: 2 })]);
    const turn = container.querySelector<HTMLElement>('[data-turn-id]')!;
    const drawer = await expand(turn);
    await userEvent.click(drawer.querySelector<HTMLElement>('[data-trace-call-id="toolu_1_0"]')!);
    expect(drawer.querySelector('[data-trace-detail]')).toHaveTextContent('claude output 0');
    expect(drawer).not.toHaveTextContent('chronicle_tool_0');
    expect(drawer.querySelector('[data-turn-trace-source]')).toBeNull();
  });

  it('falls back to Chronicle inputs and says so, with the reason the Claude record is missing', async () => {
    const { container } = renderTurns([claudeTurn(1, { unavailable: 'claude_unreadable', chronicleTools: 2 })]);
    const turn = container.querySelector<HTMLElement>('[data-turn-id]')!;
    const drawer = await expand(turn);
    expect(drawer.querySelector('[data-turn-trace-source]')).toHaveTextContent(
      'Claude 记录已清理或无法读取，这一轮没有执行过程记录',
    );
    expect(drawer.querySelector('[data-turn-trace-source]')).toHaveTextContent(
      '工具记录来自 Chronicle，只记了调用输入',
    );
    expect(drawer).toHaveTextContent('chronicle_tool_0');
  });

  it('says why a Claude turn has no process instead of saying it has none', async () => {
    const { container } = renderTurns([
      claudeTurn(1, { unavailable: 'claude_unreadable' }),
      claudeTurn(2, { unavailable: 'claude_unattributed' }),
    ]);
    const [unreadable] = container.querySelectorAll<HTMLElement>('[data-turn-id]');
    const drawer = await expand(unreadable);
    expect(drawer).toHaveTextContent('Claude 记录已清理或无法读取，这一轮没有执行过程记录');
    await userEvent.click(document.querySelector('[data-turn-drawer-next]')!);
    expect(document.querySelector('[data-turn-drawer]')).toHaveTextContent('有未归属的 Claude 记录');
    expect(screen.queryByText('这一轮没有执行过程记录')).not.toBeInTheDocument();
  });
});
