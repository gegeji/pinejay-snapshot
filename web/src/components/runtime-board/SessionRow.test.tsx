import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { commonControlsResources } from '../../../../src/shared/i18n/resources';
import { runtimeResources } from '../../../../src/shared/i18n/runtime-copy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionRow } from './SessionRow';
import type { SessionView } from '../../types-snapshot-v2';
import { webI18n } from '../../i18n';

const NOW = new Date('2026-05-16T16:43:00Z');

afterEach(async () => {
  await webI18n.changeLanguage('zh-CN');
});

function makeSession(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: 'sess_abcd1234',
    agentGroupId: 'chronicle',
    heartbeat: {
      exists: true,
      mtime: new Date(NOW.getTime() - 30_000).toISOString(),
      stale: false,
      incarnationId: 'inc_01H7',
    },
    ...overrides,
  };
}

describe('SessionRow (health model)', () => {
  it('renders display name + health word + relative last-active age', () => {
    render(<SessionRow session={makeSession()} selected={false} onSelect={() => {}} now={NOW} />);
    expect(screen.getByText('sess_abcd1234')).toBeInTheDocument();
    expect(screen.getByText('运行中').closest('[data-health-state]')).toHaveAttribute('data-health-state', 'running');
    expect(screen.getByText('30 秒前')).toBeInTheDocument();
  });

  it('shows the human display name as the primary label + topic-aware id', () => {
    render(
      <SessionRow
        session={makeSession({ displayName: '读书会·设计心理学', channelType: 'telegram' })}
        selected={false}
        onSelect={() => {}}
        now={NOW}
      />,
    );
    expect(screen.getByText('读书会·设计心理学')).toBeInTheDocument();
    expect(screen.getByText('渠道：Telegram')).toBeInTheDocument();
  });

  it('writes the session name and the topic apart, naming the channel', async () => {
    const session = makeSession({
      displayName: '修史群',
      sessionName: '每日史料整理',
      topicName: '修史群',
      channelType: 'telegram',
    });
    render(<SessionRow session={session} selected={false} onSelect={() => {}} now={NOW} />);
    expect(screen.getByText('每日史料整理')).toBeInTheDocument();
    expect(screen.getByText('话题：Telegram 修史群')).toBeInTheDocument();
    await webI18n.changeLanguage('en');
    expect(screen.getByText('Topic: Telegram 修史群')).toBeInTheDocument();
  });

  it('does not repeat the name as the topic and goes straight to the channel', () => {
    const session = makeSession({ sessionName: '修史群', topicName: ' 修史群 ', channelType: 'telegram' });
    render(<SessionRow session={session} selected={false} onSelect={() => {}} now={NOW} />);
    expect(screen.getAllByText('修史群')).toHaveLength(1);
    expect(screen.queryByText(/话题：/)).toBeNull();
    expect(screen.getByText('渠道：Telegram')).toBeInTheDocument();
  });

  it.each([
    ['wechat', '渠道：微信'],
    ['web', '渠道：Web 面板'],
    ['custom-chat', '渠道：custom-chat'],
  ])('shows %s as its display name when the session has no topic', (channelType, text) => {
    render(
      <SessionRow
        session={makeSession({ sessionName: '手动核对', channelType })}
        selected={false}
        onSelect={() => {}}
        now={NOW}
      />,
    );
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('updates the health word and channel copy after a locale change', async () => {
    render(
      <SessionRow
        session={makeSession({ channelType: 'telegram', healthStatus: 'running' })}
        selected={false}
        onSelect={() => {}}
        now={NOW}
      />,
    );
    await webI18n.changeLanguage('en');
    expect(screen.getByText('Running').closest('[data-health-state]')).toHaveAttribute('data-health-state', 'running');
    expect(screen.getByText('Channel: Telegram')).toBeInTheDocument();
  });

  it('renders the CurrentToolPill only when session.currentTool present', () => {
    const { rerender } = render(<SessionRow session={makeSession()} selected={false} onSelect={() => {}} now={NOW} />);
    expect(screen.queryByText(/Bash/)).not.toBeInTheDocument();

    rerender(
      <SessionRow
        session={makeSession({
          currentTool: {
            tool: 'Bash',
            startedAt: new Date(NOW.getTime() - 5_000).toISOString(),
            declaredTimeoutMs: 60_000,
          },
        })}
        selected={false}
        onSelect={() => {}}
        now={NOW}
      />,
    );
    expect(screen.getByText('Bash')).toBeInTheDocument();
    expect(screen.getByText('5 秒')).toBeInTheDocument();
  });

  it('marks selection on aria-selected + data attribute', () => {
    render(<SessionRow session={makeSession()} selected onSelect={() => {}} now={NOW} />);
    const btn = screen.getByRole('button');
    expect(btn).toHaveAttribute('aria-selected', 'true');
    expect(btn).toHaveAttribute('data-session-id', 'sess_abcd1234');
    expect(btn).toHaveAttribute('data-agent-group-id', 'chronicle');
  });

  it('fires onSelect with session id on click', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<SessionRow session={makeSession()} selected={false} onSelect={onSelect} now={NOW} />);
    await user.click(screen.getByRole('button'));
    expect(onSelect).toHaveBeenCalledWith('sess_abcd1234');
  });

  it('shows 无记录 when there is no last-active or heartbeat', () => {
    render(
      <SessionRow
        session={makeSession({ heartbeat: { exists: false, mtime: null, stale: false } })}
        selected={false}
        onSelect={() => {}}
        now={NOW}
      />,
    );
    expect(screen.getByText('无记录')).toBeInTheDocument();
    expect(screen.getByText('空闲').closest('[data-health-state]')).toHaveAttribute('data-health-state', 'idle');
  });

  it('marks an error row with its status word in red + data-alarm + real-signal pill', () => {
    render(
      <SessionRow
        session={makeSession({
          healthStatus: 'error',
          lastError: 'TelegramError 429',
          health: { pendingDue: 0, pendingFuture: 0, processing: 0, retrying: 0, failed: 3 },
        })}
        selected={false}
        onSelect={() => {}}
        now={NOW}
      />,
    );
    const btn = screen.getByRole('button');
    expect(screen.getByText('出错').closest('[data-status-dot]')).toHaveAttribute('data-status-dot', 'danger');
    expect(btn.className).not.toContain('border-l');
    expect(btn).toHaveAttribute('data-alarm', 'true');
    expect(btn).toHaveAttribute('data-status', 'errored');
    expect(btn).toHaveAttribute('data-health-status', 'error');
    expect(btn).toHaveAttribute('data-session-id', 'sess_abcd1234');
    expect(btn).toHaveAttribute('data-agent-group-id', 'chronicle');
    expect(screen.getByText('投递失败')).toBeInTheDocument();
    expect(screen.getByText('TelegramError 429')).toBeInTheDocument();
  });

  it('omits the alarm channel on a healthy idle row', () => {
    render(
      <SessionRow session={makeSession({ healthStatus: 'idle' })} selected={false} onSelect={() => {}} now={NOW} />,
    );
    const btn = screen.getByRole('button');
    expect(btn.className).not.toContain('border-l-sev-error');
    expect(btn).not.toHaveAttribute('data-alarm');
  });

  it('lays the row out on the grid template of the panel head', () => {
    render(
      <SessionRow
        session={makeSession()}
        selected={false}
        onSelect={() => {}}
        now={NOW}
        columns="sm:grid-cols-[1fr_1fr_120px]"
      />,
    );
    expect(screen.getByRole('button')).toHaveClass('grid', 'sm:grid-cols-[1fr_1fr_120px]', 'hover:bg-hover');
  });
});

it('hot switches actual relative time and tool duration in four locales while retaining selection and raw names', async () => {
  const engine = i18next.createInstance();
  await engine.init({
    resources: Object.fromEntries(
      Object.entries(commonControlsResources).map(([locale, bundle]) => [
        locale,
        {
          translation: {
            ...runtimeResources[locale as keyof typeof runtimeResources].translation,
            ...bundle.translation,
          },
        },
      ]),
    ),
    lng: 'zh-CN',
    fallbackLng: false,
    supportedLngs: ['zh-CN', 'en', 'zh-HK', 'ja'],
    interpolation: { escapeValue: false },
  });
  const select = vi.fn();
  render(
    <I18nextProvider i18n={engine}>
      <SessionRow
        selected
        onSelect={select}
        now={NOW}
        session={makeSession({
          displayName: '原文・Book Club',
          currentTool: {
            tool: 'custom_tool原文',
            startedAt: new Date(NOW.getTime() - 5_000).toISOString(),
            declaredTimeoutMs: 60_000,
          },
        })}
      />
    </I18nextProvider>,
  );
  const row = screen.getByRole('button');
  for (const [locale, age, duration] of [
    ['zh-CN', '30 秒前', '5 秒'],
    ['en', '30 seconds ago', '5 seconds'],
    ['zh-HK', '30 秒前', '5 秒'],
    ['ja', '30秒前', '5秒'],
  ]) {
    await act(() => engine.changeLanguage(locale));
    expect(screen.getByRole('button')).toBe(row);
    expect(row).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(age)).toBeInTheDocument();
    expect(screen.getByText(duration)).toBeInTheDocument();
    expect(screen.getByText('原文・Book Club')).toBeInTheDocument();
    expect(screen.getByText('custom_tool原文')).toBeInTheDocument();
    expect(select).not.toHaveBeenCalled();
  }
  await userEvent.setup().click(row);
  expect(select).toHaveBeenCalledExactlyOnceWith('sess_abcd1234');
});
