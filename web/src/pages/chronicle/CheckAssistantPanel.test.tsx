import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CheckAssistant, CheckAssistantView } from '../../hooks/useCheckAssistant';
import { useMessage, webI18n } from '../../i18n';
import { CheckAssistantPanel, lastExchange } from './CheckAssistantPanel';
import { translator } from './CheckIssueAnswer';

const turns = [
  { role: 'assistant' as const, text: '材料看过了。', at: '2000-01-05T00:00:00Z' },
  { role: 'user' as const, text: '伯婆也算他们家的', at: '2000-01-05T00:01:00Z' },
  { role: 'assistant' as const, text: '好。成员加上伯婆，左边的改动已更新。', at: '2000-01-05T00:01:30Z' },
];

function assistant(view: Partial<CheckAssistantView>, over: Partial<CheckAssistant> = {}): CheckAssistant {
  return {
    view: { requestId: 7, state: 'online', model: 'Opus 5.5', working: false, turns, logs: [], ...view },
    sending: false,
    failed: false,
    say: vi.fn(async () => true),
    retry: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
    ...over,
  };
}

function Panel({ a, narrow = false }: { a: CheckAssistant; narrow?: boolean }) {
  const t = translator(useMessage());
  return <CheckAssistantPanel assistant={a} narrow={narrow} t={t} />;
}

describe('the check assistant panel', () => {
  beforeEach(async () => {
    await webI18n.changeLanguage('zh-CN');
  });

  it('shows the model online, the latest exchange and sends a line', async () => {
    const a = assistant({});
    render(<Panel a={a} />);
    expect(screen.getByText('Opus 5.5 在线')).toBeInTheDocument();
    expect(screen.getByText('伯婆也算他们家的')).toBeInTheDocument();
    expect(screen.getByText('好。成员加上伯婆，左边的改动已更新。')).toBeInTheDocument();
    expect(screen.queryByText('材料看过了。')).not.toBeInTheDocument();
    const box = screen.getByRole('textbox', { name: '补充一句，或让它再查' });
    await userEvent.setup().type(box, '再查查四伯母{Enter}');
    expect(a.say).toHaveBeenCalledWith('再查查四伯母');
  });

  it('says it is coming online while it starts or waits, and that it is looking into a line', () => {
    render(<Panel a={assistant({ state: 'standby', working: true })} />);
    expect(screen.getByText('正在上线')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('正在查……');
  });

  it('when unavailable offers a retry and takes no line', async () => {
    const a = assistant({ state: 'unavailable' });
    render(<Panel a={a} />);
    expect(screen.getByText('暂时不可用')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toBeDisabled();
    await userEvent.setup().click(screen.getByRole('button', { name: '重试' }));
    expect(a.retry).toHaveBeenCalled();
  });

  it('once ended shows the kept conversation on request and has no input', async () => {
    const log = { id: 1, sessionId: 's', reason: '确认写入', turns, endedAt: '2000-01-05T00:02:00Z' };
    render(<Panel a={assistant({ state: 'ended', turns: [], logs: [log] })} />);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByText('材料看过了。')).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: '看对话' }));
    expect(screen.getByText('材料看过了。')).toBeInTheDocument();
  });

  it('on a narrow screen shows only the latest reply, with the conversation behind a link', () => {
    render(<Panel a={assistant({})} narrow />);
    expect(screen.getByText(/好。成员加上伯婆/)).toBeInTheDocument();
    expect(screen.queryByText('伯婆也算他们家的')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '看对话' })).toBeInTheDocument();
  });

  it('takes the last thing the user said and the reply after it', () => {
    expect(lastExchange(turns).map((t) => t.text)).toEqual(['伯婆也算他们家的', '好。成员加上伯婆，左边的改动已更新。']);
    expect(lastExchange(turns.slice(0, 1)).map((t) => t.text)).toEqual(['材料看过了。']);
  });
});
