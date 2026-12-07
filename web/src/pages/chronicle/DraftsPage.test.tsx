import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DraftsPage, { DraftPastePage } from './DraftsPage';
import { webI18n } from '../../i18n';

const item = (id: string, over: Record<string, unknown> = {}) => ({
  documentKey: `purewriter:${id}`,
  articleId: id,
  title: `文章${id}`,
  firstLine: '第一句',
  createdAt: 1,
  updatedAt: 2,
  chars: 1240,
  status: 'new',
  changeCount: 0,
  contentSha256: 'sha',
  ...over,
});

const list = (items: unknown[], over: Record<string, unknown> = {}) => ({
  ok: true,
  configured: true,
  book: '示例书',
  latestUpdate: 2,
  items,
  skipped: [],
  documents: [],
  ...over,
});

const change = (over: Record<string, unknown> = {}) => ({
  key: 'k1',
  newStart: 2,
  newEnd: 3,
  oldText: '甲',
  newText: '乙',
  contextBefore: '前面',
  contextAfter: '后面',
  defaultKind: 'typo',
  statements: [],
  ...over,
});

const detail = (changes: Array<Record<string, unknown>>, baseVersion = 1) => ({
  ok: true,
  item: item('a', { status: 'changed', changeCount: changes.length }),
  text: '前面乙后面',
  variants: null,
  preview: { baseVersion, nextVersion: baseVersion + 1, contentSha256: 'sha', fingerprint: 'fp', changes },
  versions: baseVersion ? [{ version: 1, fragmentId: 9, committedAt: '2026-01-01T00:00:00Z', changes: [] }] : [],
});

type Handler = (url: string, init?: RequestInit) => { status?: number; body: unknown };

function serve(handler: Handler) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { status = 200, body } = handler(String(input), init);
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }),
  );
}

function show(path = '/m/chronicle/drafts') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/m/chronicle/drafts" element={<DraftsPage />} />
        <Route path="/m/chronicle/drafts/paste" element={<DraftPastePage />} />
        <Route path="/m/chronicle/drafts/:articleId" element={<DraftsPage />} />
      </Routes>
    </MemoryRouter>,
  );
  return userEvent.setup();
}

beforeEach(async () => {
  await webI18n.changeLanguage('zh-CN');
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('DraftsPage', () => {
  it('leaves the book out of the title until the list has loaded', async () => {
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
    );
    show();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('待提交');
    answer(
      new Response(JSON.stringify(list([item('a'), item('b')])), { headers: { 'content-type': 'application/json' } }),
    );
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('《示例书》待提交'));
  });

  it('lists several drafts for the user to choose from', async () => {
    serve(() => ({ body: list([item('b', { updatedAt: 3 }), item('a')], { latestUpdate: Date.now() }) }));
    show();
    expect(await screen.findByText('文章a')).toBeTruthy();
    expect(screen.getAllByText(/读到的最新修改：今天 \d/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/^文章[ab]$/).map((title) => title.textContent)).toEqual(['文章b', '文章a']);
  });

  it('opens the only draft directly, on its full text when it is new', async () => {
    serve((url) =>
      url.includes('/item') ? { body: { ...detail([], 0), item: item('a') } } : { body: list([item('a')]) },
    );
    show();
    expect(await screen.findByText('前面乙后面')).toBeTruthy();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.getByRole('button', { name: '提交第 1 版' })).toBeTruthy();
  });

  it('opens a changed draft on its changes and offers the full text', async () => {
    serve((url) =>
      url.includes('/item') ? { body: detail([change()]) } : { body: list([item('a', { status: 'changed' })]) },
    );
    const user = show();
    expect(await screen.findByRole('tab', { name: '改动 1', selected: true })).toBeTruthy();
    expect(await screen.findByRole('button', { name: '错字', pressed: true })).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: '全文' }));
    expect(screen.queryByRole('button', { name: '错字' })).toBeNull();
    expect(screen.getByText('乙').tagName).toBe('INS');
  });

  it('holds the submit until a cited change has a type', async () => {
    const cited = change({ defaultKind: null, statements: [{ id: 3, content: '示例丙去了苏州' }] });
    const posts: unknown[] = [];
    serve((url, init) => {
      if (init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        return {
          body: {
            ok: true,
            versions: [{ version: 2, fragmentId: 10, committedAt: '2026-01-02T00:00:00Z', changes: ['correction'] }],
          },
        };
      }
      return url.includes('/item') ? { body: detail([cited]) } : { body: list([item('a', { status: 'changed' })]) };
    });
    const user = show();
    const blocked = await screen.findByRole('button', { name: '还有 1 处要选分类' });
    expect((blocked as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText('“示例丙去了苏州”').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: '原文更正' }));
    await user.click(screen.getByRole('button', { name: '提交第 2 版' }));
    expect(await screen.findByText('第 2 版已提交')).toBeTruthy();
    expect(posts[0]).toMatchObject({
      articleId: 'a',
      contentSha256: 'sha',
      baseVersion: 1,
      fingerprint: 'fp',
      classifications: { k1: 'correction' },
    });
    expect(screen.getByText('下一轮整理')).toBeTruthy();
  });

  it('writes nothing when the text moved on, and keeps the choices through a refresh', async () => {
    let posted = false;
    serve((url, init) => {
      if (init?.method === 'POST') {
        posted = true;
        return { status: 409, body: { ok: false, code: 'STALE', updatedAt: Date.UTC(2026, 0, 1, 6, 58) } };
      }
      return url.includes('/item') ? { body: detail([change()]) } : { body: list([item('a', { status: 'changed' })]) };
    });
    const user = show();
    await user.click(await screen.findByRole('button', { name: '原文更正' }));
    await user.click(screen.getByRole('button', { name: '提交第 2 版' }));
    expect(await screen.findByText(/又改过/)).toBeTruthy();
    expect(posted).toBe(true);
    expect((screen.getByRole('button', { name: '刷新后才能提交' }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '原文更正', pressed: true })).toBeTruthy());
    expect(screen.getByRole('button', { name: '提交第 2 版' })).toBeTruthy();
  });

  it('asks which device to keep when two copies differ', async () => {
    const variants = [
      { deviceLabel: '手机', content: '买了橘子' },
      { deviceLabel: '平板', content: '什么也没买' },
    ];
    serve((url) =>
      url.includes('/item')
        ? {
            body: {
              ok: true,
              item: item('a', { status: 'conflict' }),
              text: url.includes('variant') ? '什么也没买' : null,
              variants,
              preview: url.includes('variant') ? detail([], 0).preview : null,
              versions: [],
            },
          }
        : { body: list([item('a', { status: 'conflict' })]) },
    );
    const user = show();
    await user.click(await screen.findByRole('button', { name: /平板/ }));
    await user.click(screen.getByRole('button', { name: '用平板这份继续审阅' }));
    expect(await screen.findByRole('button', { name: '提交第 1 版' })).toBeTruthy();
  });

  it('does not let an earlier default stand in for a choice once a statement cites the change', async () => {
    let cited = false;
    serve((url, init) => {
      if (init?.method === 'POST') return { status: 409, body: { ok: false, code: 'STALE' } };
      if (!url.includes('/item')) return { body: list([item('a', { status: 'changed' })]) };
      return {
        body: detail([cited ? change({ defaultKind: null, statements: [{ id: 3, content: '示例' }] }) : change()]),
      };
    });
    const user = show();
    await user.click(await screen.findByRole('button', { name: '提交第 2 版' }));
    cited = true;
    await user.click(await screen.findByRole('button', { name: '刷新' }));
    const blocked = await screen.findByRole('button', { name: '还有 1 处要选分类' });
    expect((blocked as HTMLButtonElement).disabled).toBe(true);
  });

  it('marks the words that differ between two devices', async () => {
    const variants = [
      { deviceLabel: '手机', content: '先去了菜场，买了橘子，回来了。' },
      { deviceLabel: '平板', content: '先去了菜场，什么也没买，回来了。' },
    ];
    serve((url) =>
      url.includes('/item')
        ? {
            body: {
              ok: true,
              item: item('a', { status: 'conflict' }),
              text: null,
              variants,
              preview: null,
              versions: [],
            },
          }
        : { body: list([item('a', { status: 'conflict' })]) },
    );
    show();
    expect((await screen.findByText('买了橘子')).tagName).toBe('INS');
  });

  it('says a draft is too long instead of offering to submit it', async () => {
    serve((url) =>
      url.includes('/item')
        ? {
            body: { ok: true, item: item('a'), tooLong: true, text: null, variants: null, preview: null, versions: [] },
          }
        : { body: list([item('a')]) },
    );
    show();
    expect(await screen.findByText(/太长不能提交/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /提交第/ })).toBeNull();
    expect(screen.getByRole('button', { name: '跳过' })).toBeTruthy();
  });

  it('offers paste when the source cannot be read', async () => {
    serve(() => ({ body: list([], { sourceUnreadable: true }) }));
    show();
    expect(await screen.findByText(/现在读不了同步文件/)).toBeTruthy();
    expect(screen.getAllByRole('link', { name: '粘贴提交' }).length).toBeGreaterThan(0);
  });
});

describe('DraftPastePage', () => {
  it('needs text, then reviews before anything is written', async () => {
    const posts: string[] = [];
    serve((url, init) => {
      if (init?.method === 'POST') {
        posts.push(url);
        return { body: { ok: true, preview: { baseVersion: 0, nextVersion: 1, contentSha256: 'sha', changes: [] } } };
      }
      return { body: list([], { configured: false }) };
    });
    const user = show('/m/chronicle/drafts/paste');
    const next = await screen.findByRole('button', { name: '下一步：审阅' });
    expect((next as HTMLButtonElement).disabled).toBe(true);
    await user.type(screen.getByLabelText('全文'), '粘贴的全文');
    await user.click(next);
    expect(await screen.findByRole('button', { name: '提交第 1 版' })).toBeTruthy();
    expect(posts.every((url) => url.endsWith('paste-preview'))).toBe(true);
  });
});
