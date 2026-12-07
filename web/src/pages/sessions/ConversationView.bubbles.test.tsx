import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { webI18n } from '../../i18n';
import type { DrawerInboundMsg, DrawerOutboundMsg } from '../../hooks/useSessionDetail';
import { ConversationView } from './ConversationView';
import { mergeConversationOutbound } from './conversationOutbound';
import { attachmentUrl } from './bubbleAttachments';
import { isRenderableMarkdown } from './BubbleText';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../../lib/apiFetch', () => ({ apiFetch }));

function turn(id: string, at: string, content: unknown = { text: `question ${id}` }): DrawerInboundMsg {
  return { id, seq: 1, kind: 'chat', timestamp: at, status: '', content: JSON.stringify(content) } as DrawerInboundMsg;
}

function out(id: string, inReplyTo: string | null, kind: string, at: string, content: unknown): DrawerOutboundMsg {
  return { id, in_reply_to: inReplyTo, kind, timestamp: at, content: JSON.stringify(content) } as DrawerOutboundMsg;
}

function view(inbound: DrawerInboundMsg[], outbound: DrawerOutboundMsg[]) {
  return render(
    <MemoryRouter>
      <ConversationView sessionId="sess-1" inbound={inbound} outbound={outbound} processing={[]} />
    </MemoryRouter>,
  );
}

function served(status: number, type = 'image/png') {
  apiFetch.mockResolvedValue({ ok: status === 200, status, blob: async () => new Blob(['x'], { type }) });
}

beforeEach(() => {
  apiFetch.mockReset();
  URL.createObjectURL = vi.fn(() => 'blob:test');
  URL.revokeObjectURL = vi.fn();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await webI18n.changeLanguage('zh-CN');
});

describe('Markdown in bubbles', () => {
  it('renders the reply as Markdown at bubble density, for both sides, with no raw HTML', () => {
    const reply = [
      '## 小结',
      '',
      '先看**成本**：',
      '',
      '1. 第一条',
      '2. 第二条',
      '',
      '> 引用',
      '',
      '| 问题 | 看什么 |',
      '|---|---|',
      '| 飞不飞 | 可变成本 |',
      '',
      '<script>alert(1)</script>',
    ].join('\n');
    const { container } = view(
      [turn('i1', '2026-11-01T01:00:00Z', { text: '**加粗**的问题' })],
      [out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', { text: reply })],
    );
    expect(screen.getByRole('heading', { name: '小结' })).toHaveClass('text-[15px]', 'font-semibold');
    expect(container.querySelectorAll('[data-message-role="agent"] strong')[0]).toHaveTextContent('成本');
    expect(container.querySelector('[data-message-role="user"] strong')).toHaveTextContent('加粗');
    expect(container.textContent).not.toContain('**');
    expect(container.querySelector('[data-message-role="agent"] ol')).toHaveClass('bubble-ol');
    expect(container.querySelector('blockquote')).toHaveClass('bubble-quote');
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(container.querySelector('script')).toBeNull();
  });

  it('folds a reply taller than 30 lines and expands and collapses it', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(212 * 22);
    const { container } = view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', { text: 'long reply' })],
    );
    const body = container.querySelector('[data-message-role="agent"] [data-bubble-text]') as HTMLElement;
    expect(body.style.maxHeight).toBe('660px');
    const agent = within(container.querySelector('[data-message-role="agent"]') as HTMLElement);
    await userEvent.click(agent.getByRole('button', { name: '显示全文 212 行' }));
    expect(body.style.maxHeight).toBe('');
    await userEvent.click(agent.getByRole('button', { name: '收起' }));
    expect(body.style.maxHeight).toBe('660px');
    height.mockReturnValue(30 * 22);
  });

  it('does not fold a reply of exactly 30 lines', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(30 * 22);
    view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', { text: 'thirty lines' })],
    );
    expect(screen.queryByRole('button', { name: /显示全文/ })).toBeNull();
  });

  it('writes the fold control in the other locales', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(40 * 22);
    await webI18n.changeLanguage('en');
    view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', { text: 'long reply' })],
    );
    expect(screen.getAllByRole('button', { name: 'Show full text, 40 lines' }).length).toBeGreaterThan(0);
  });
});

describe('attachments in the turn they belong to', () => {
  it('shows a chart as a card that opens the widget page, two to a row, and labels an untitled one with its time', () => {
    const { container } = view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [
        out('c1', 'i1', 'widget_attachment', '2026-11-01T01:00:06Z', {
          widget_id: 'w1',
          publication_id: 'p1',
          title: '边际成本曲线',
        }),
        out('c2', null, 'widget_attachment', '2026-11-01T01:00:07Z', { widget_id: 'w2', publication_id: 'p2' }),
      ],
    );
    const titled = screen.getByRole('link', { name: /边际成本曲线/ });
    expect(titled).toHaveAttribute('href', '/widgets/w1');
    expect(titled.querySelector('img')).toHaveAttribute('src', '/api/widgets/w1.png?publication=p1');
    const untitled = screen.getByRole('link', { name: /^打开图表 图表，/ });
    expect(untitled).toHaveAttribute('href', '/widgets/w2');
    expect(container.querySelector('[data-attachments] .grid')).toHaveClass('grid-cols-2');
    expect(container.textContent).not.toContain('互动地图附件');
  });

  it('binds an old attachment row with no reply target to the closest earlier turn', () => {
    const { container } = view(
      [turn('i1', '2026-11-01T01:00:00Z'), turn('i2', '2026-11-01T02:00:00Z')],
      [
        out('c1', null, 'widget_attachment', '2026-11-01T01:30:00Z', {
          widget_id: 'w1',
          publication_id: 'p1',
          title: '甲',
        }),
        out('c2', null, 'widget_attachment', '2026-11-01T02:30:00Z', {
          widget_id: 'w2',
          publication_id: 'p2',
          title: '乙',
        }),
      ],
    );
    expect(container.querySelector('[data-turn-id="i1"]')).toHaveTextContent('甲');
    expect(container.querySelector('[data-turn-id="i1"]')).not.toHaveTextContent('乙');
    expect(container.querySelector('[data-turn-id="i2"]')).toHaveTextContent('乙');
    expect(container.querySelectorAll('[data-standalone-outbound-id]')).toHaveLength(0);
  });

  it('leaves an attachment older than every turn standalone', () => {
    const { container } = view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [
        out('c0', null, 'widget_attachment', '2026-10-31T01:00:00Z', {
          widget_id: 'w0',
          publication_id: 'p0',
          title: '早',
        }),
      ],
    );
    expect(container.querySelector('[data-standalone-outbound-id="c0"]')).toHaveTextContent('早');
  });

  it('shows an image the user sent above the bubble, fetched with the panel token, and enlarges it', async () => {
    served(200);
    view(
      [
        turn('i1', '2026-11-01T01:00:00Z', {
          text: '看这张图',
          attachments: [
            {
              type: 'image',
              status: 'available',
              name: 'image.jpg',
              mime_type: 'image/jpeg',
              size: 12000,
              local_path: 'inbox/i1/image.jpg',
            },
          ],
        }),
      ],
      [],
    );
    const open = await screen.findByRole('button', { name: '放大查看 image.jpg' });
    expect(apiFetch).toHaveBeenCalledWith('/api/runtime-board/sessions/sess-1/attachments/inbox/i1/image.jpg');
    await userEvent.click(open);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows a sent image kept after delivery in the turn that sent it and enlarges it', async () => {
    served(200);
    const { container } = view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', { text: '图在这', files: ['plot.png'] })],
    );
    const open = await screen.findByRole('button', { name: '放大查看 plot.png' });
    expect(apiFetch).toHaveBeenCalledWith('/api/runtime-board/sessions/sess-1/attachments/outbox/o1/plot.png');
    expect(container.querySelector('[data-attachment="image"]')).toBeInTheDocument();
    await userEvent.click(open);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows the file name and the reason when the bytes were not kept', () => {
    const { container } = view(
      [
        turn('i1', '2026-11-01T01:00:00Z', {
          text: '文件',
          attachments: [
            {
              type: 'file',
              status: 'unavailable',
              name: 'SA_2026-10.epub',
              size: 22127820,
              reason: 'file is too large',
            },
          ],
        }),
      ],
      [],
    );
    const row = container.querySelector('[data-attachment="file"]')!;
    expect(row).toHaveTextContent('SA_2026-10.epub');
    expect(row).toHaveTextContent('21 MB，文件太大，没有下载');
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('falls back to a file row with the reason when the Host no longer has a sent image', async () => {
    served(404);
    const { container } = view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', { text: '图在这', files: ['plot.png'] })],
    );
    await waitFor(() => expect(container.querySelector('[data-attachment="file"]')).toBeInTheDocument());
    expect(container.querySelector('[data-attachment="file"]')).toHaveTextContent('plot.png');
    expect(container.querySelector('[data-attachment="file"]')).toHaveTextContent('文件已不在');
  });

  it('shows image syntax as the attached image of that name and as a bare file name otherwise, never fetching the address', async () => {
    served(200);
    const { container } = view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [
        out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', {
          text: '![图](/workspace/agent/plot.png)\n\n![别处](https://example.com/other.png)',
          files: ['plot.png'],
        }),
      ],
    );
    await screen.findAllByRole('button', { name: '放大查看 plot.png' });
    expect(container.querySelector('img[src^="http"]')).toBeNull();
    expect(container.querySelector('[data-message-role="agent"] [data-bubble-text]')).toHaveTextContent('other.png');
  });

  it('offers a voice message with play and a document with download', () => {
    const { container } = view(
      [
        turn('i1', '2026-11-01T01:00:00Z', {
          text: '音频和文档',
          attachments: [
            { type: 'audio', status: 'available', name: 'voice.ogg', size: 14000, local_path: 'inbox/i1/voice.ogg' },
            {
              type: 'file',
              status: 'available',
              name: 'chapter.pdf',
              size: 2400000,
              local_path: 'inbox/i1/chapter.pdf',
            },
          ],
        }),
      ],
      [],
    );
    expect(container.querySelector('[data-attachment="audio"]')).toHaveTextContent('语音');
    expect(screen.getByRole('button', { name: '播放' })).toBeInTheDocument();
    expect(container.querySelector('[data-attachment="file"]')).toHaveTextContent('chapter.pdf');
    expect(screen.getByRole('button', { name: '下载' })).toBeInTheDocument();
  });
});

describe('bubble robustness and attachment behaviour', () => {
  it('builds the attachment URL for a real inbox directory name with its colons encoded', () => {
    const id = '-1003941184946:11552:qa2_agent';
    expect(attachmentUrl('sess-1', { area: 'inbox', messageId: id, name: 'image.jpg' })).toBe(
      '/api/runtime-board/sessions/sess-1/attachments/inbox/-1003941184946%3A11552%3Aqa2_agent/image.jpg',
    );
  });

  it('falls back to the plain text when the Markdown cannot be rendered', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const deep = `${'> '.repeat(2000)}deep quote`;
    const deepList = `${'- '.repeat(500)}deep item`;
    const { container } = view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', { text: deep })],
    );
    expect(container.querySelector('[data-message-role="agent"] [data-bubble-text]')).toHaveTextContent('deep quote');
    expect(container.querySelector('[data-message-role="user"]')).toHaveTextContent('question i1');
    expect(container.querySelector('blockquote')).toBeNull();
    consoleError.mockRestore();
    expect(isRenderableMarkdown(deepList)).toBe(false);
    expect(isRenderableMarkdown('> one level\n\n- a\n  - b')).toBe(true);
  });

  it('opens external links in a new tab without opener access', () => {
    view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [
        out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', {
          text: '[site](https://example.com/a) and [here](/widgets/w1)',
        }),
      ],
    );
    const external = screen.getByRole('link', { name: 'site' });
    expect(external).toHaveAttribute('target', '_blank');
    expect(external.getAttribute('rel')).toContain('noopener');
    expect(external.getAttribute('rel')).toContain('noreferrer');
    expect(screen.getByRole('link', { name: 'here' })).not.toHaveAttribute('target');
  });

  it('does not fetch an image until it is near the viewport', async () => {
    served(200);
    let callback: IntersectionObserverCallback = () => undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: IntersectionObserverCallback) {
          callback = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    view(
      [
        turn('i1', '2026-11-01T01:00:00Z', {
          text: 'img',
          attachments: [{ type: 'image', status: 'available', name: 'a.jpg', local_path: 'inbox/i1/a.jpg' }],
        }),
      ],
      [],
    );
    expect(apiFetch).not.toHaveBeenCalled();
    callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    await screen.findByRole('button', { name: '放大查看 a.jpg' });
    expect(apiFetch).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('keeps focus in the enlarged view and returns it to the thumbnail on close', async () => {
    served(200);
    view(
      [
        turn('i1', '2026-11-01T01:00:00Z', {
          text: 'img',
          attachments: [{ type: 'image', status: 'available', name: 'a.jpg', local_path: 'inbox/i1/a.jpg' }],
        }),
      ],
      [],
    );
    const thumb = await screen.findByRole('button', { name: '放大查看 a.jpg' });
    await userEvent.click(thumb);
    const dialog = screen.getByRole('dialog');
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    await userEvent.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(thumb).toHaveFocus());
  });

  it('keeps a missing inline image valid markup: no list inside the paragraph', async () => {
    served(404);
    const { container } = view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', { text: '![x](/w/plot.png)', files: ['plot.png'] })],
    );
    await waitFor(() =>
      expect(container.querySelector('[data-bubble-text] p [data-attachment="file"]')).not.toBeNull(),
    );
    expect(container.querySelector('[data-bubble-text] p ul')).toBeNull();
  });

  it('counts rendered line boxes, not block gaps, in the fold control', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900);
    const rects = Array.from({ length: 36 }, (_, i) => ({ top: i * 22 + Math.floor(i / 2) * 10, height: 22 }));
    const original = Range.prototype.getClientRects;
    Range.prototype.getClientRects = (() => rects as unknown as DOMRectList) as never;
    onTestFinished(() => {
      Range.prototype.getClientRects = original;
    });
    view(
      [turn('i1', '2026-11-01T01:00:00Z')],
      [out('o1', 'i1', 'chat', '2026-11-01T01:00:05Z', { text: 'long reply' })],
    );
    expect(screen.getAllByRole('button', { name: '显示全文 36 行' }).length).toBeGreaterThan(0);
  });
});

describe('attachments that cannot be read or were not delivered', () => {
  it('shows the missing state when a download finds the bytes gone', async () => {
    apiFetch.mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(['x']) });
    const { container } = view(
      [
        turn('i1', '2026-11-01T01:00:00Z', {
          text: 'doc',
          attachments: [
            { type: 'file', status: 'available', name: 'chapter.pdf', size: 1000, local_path: 'inbox/i1/chapter.pdf' },
          ],
        }),
      ],
      [],
    );
    apiFetch.mockResolvedValue({ ok: false, status: 404 });
    await userEvent.click(screen.getByRole('button', { name: '下载' }));
    await waitFor(() => expect(container.querySelector('[data-attachment="file"]')).toHaveTextContent('文件已不在'));
    expect(screen.queryByRole('button', { name: '下载' })).toBeNull();
  });

  it('shows the missing state when a voice message cannot be fetched', async () => {
    apiFetch.mockResolvedValue({ ok: false, status: 404 });
    const { container } = view(
      [
        turn('i1', '2026-11-01T01:00:00Z', {
          text: 'voice',
          attachments: [
            { type: 'audio', status: 'available', name: 'v.ogg', size: 1000, local_path: 'inbox/i1/v.ogg' },
          ],
        }),
      ],
      [],
    );
    await userEvent.click(screen.getByRole('button', { name: '播放' }));
    await waitFor(() => expect(container.querySelector('[data-attachment="audio"]')).toHaveTextContent('文件已不在'));
    expect(screen.queryByRole('button', { name: '播放' })).toBeNull();
  });

  it('marks a failed or blocked chart and file on the attachment, and keeps a delivered one quiet', () => {
    const row = (id: string, status: string, kind: string, content: unknown) => ({
      ...out(id, 'i1', kind, '2026-11-01T01:00:06Z', content),
      delivery_status: status,
    });
    const { container } = view([turn('i1', '2026-11-01T01:00:00Z')], [
      row('c1', 'failed', 'widget_attachment', { widget_id: 'w1', title: '失败的图' }),
      row('c2', 'delivered', 'widget_attachment', { widget_id: 'w2', title: '成功的图' }),
      row('f1', 'retrying', 'file', { files: ['a.pdf'] }),
      row('f2', 'blocked', 'file', { files: ['b.pdf'] }),
    ] as DrawerOutboundMsg[]);
    const marks = [...container.querySelectorAll('[data-delivery-issue]')].map((node) => node.textContent);
    expect(marks).toEqual(['投递失败', '正在重试', '投递受阻']);
    expect(container.querySelector('[data-attachment="chart"]:not(:has([data-delivery-issue]))')).toHaveTextContent(
      '成功的图',
    );
  });
});

describe('older unbound rows from the drawer', () => {
  const row = (id: string, at: string) => out(id, null, 'widget_attachment', at, { widget_id: id });

  it('are dropped while earlier turns are unloaded, so they do not pile up before the first loaded turn', () => {
    const merged = mergeConversationOutbound(
      [row('page', '2026-11-01T03:00:00Z')],
      [row('old', '2026-11-01T01:00:00Z'), row('new', '2026-11-01T04:00:00Z')],
      '2026-11-01T02:00:00Z',
    );
    expect(merged.map((item) => item.id)).toEqual(['page', 'new']);
  });

  it('are kept when every turn is loaded', () => {
    const merged = mergeConversationOutbound([], [row('old', '2026-11-01T01:00:00Z')], null);
    expect(merged.map((item) => item.id)).toEqual(['old']);
  });
});
