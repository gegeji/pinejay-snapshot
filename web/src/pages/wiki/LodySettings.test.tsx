import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { __resetQueryCacheForTest } from '../../lib/queryCache';
import WikiPage from './WikiPage';

afterEach(() => {
  vi.restoreAllMocks();
  __resetQueryCacheForTest();
});

const TOKEN = {
  id: 'tok_1',
  caller: 'lody',
  label: 'Lody',
  createdBy: 'owner',
  createdAt: '2026-11-20T08:30:00.000Z',
  revokedAt: null,
  lastUsedAt: '2026-11-20T08:41:00.000Z',
};
const ingest = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  ingestId: id,
  status,
  snapshotId: `xs_${id}`,
  topic: 'Invented topic',
  sessionTitle: `Session ${id}`,
  request: `Record ${id}`,
  queuedAt: '2026-11-20T08:41:00.000Z',
  startedAt: null,
  finishedAt: null,
  pagesCreated: [],
  pagesUpdated: [],
  error: null,
  ...extra,
});
const INGESTS = [
  ingest('xi_done', 'done', {
    pagesCreated: [{ pageId: 'pg_new', title: 'Invented page' }],
    pagesUpdated: [{ pageId: 'pg_old', title: 'Older page' }],
  }),
  ingest('xi_failed', 'failed', { error: 'deadline' }),
];

let posts: string[] = [];

function installFetch() {
  posts = [];
  globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      Promise.resolve({ ok: status < 400, status, json: async () => body } as Response);
    if (init?.method === 'POST') {
      posts.push(url);
      if (url.endsWith('/external/tokens')) return json({ token: TOKEN, secret: 'pjw_invented-secret', revoked: [] });
      return json({ ok: true });
    }
    if (url.endsWith('/wiki/external/tokens')) return json({ tokens: [TOKEN] });
    if (url.endsWith('/wiki/external/ingests')) return json({ ingests: INGESTS });
    return json({ error: 'not-found' }, 404);
  }) as unknown as typeof fetch;
}

function renderPage() {
  render(
    <MemoryRouter initialEntries={['/m/wiki?view=lody']}>
      <WikiPage />
    </MemoryRouter>,
  );
}

describe('the Lody settings page', () => {
  it('shows the token and shows a new secret once after reissuing', async () => {
    installFetch();
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Lody 接入' })).toBeInTheDocument();
    const token = (await screen.findByText('有效')).closest('[data-lody-token]') as HTMLElement;
    fireEvent.click(within(token).getByRole('button', { name: '重新签发' }));
    expect(await screen.findByText('pjw_invented-secret')).toBeInTheDocument();
    expect(posts.some((url) => url.endsWith('/external/tokens'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '我已存好' }));
    expect(screen.queryByText('pjw_invented-secret')).toBeNull();
  });

  it('offers undo only on a finished hand-in and confirms what it removes', async () => {
    installFetch();
    renderPage();
    const done = (await screen.findByText('Session xi_done')).closest('[data-lody-ingest]') as HTMLElement;
    const failed = screen.getByText('Session xi_failed').closest('[data-lody-ingest]') as HTMLElement;
    expect(within(failed).queryByRole('button', { name: '撤销' })).toBeNull();
    expect(within(failed).getByText('任务超时')).toBeInTheDocument();
    fireEvent.click(within(done).getByRole('button', { name: '撤销' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('删除新建的“Invented page”，退回“Older page”改过的内容。')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认撤销' }));
    await vi.waitFor(() => expect(posts.some((url) => url.endsWith('/external/ingests/xi_done/undo'))).toBe(true));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps a failed undo open and says so inside the dialog, not on the page', async () => {
    installFetch();
    const ok = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && String(input).endsWith('/undo')) {
        posts.push(String(input));
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'boom' }) } as Response);
      }
      return ok(input, init);
    }) as unknown as typeof fetch;
    renderPage();
    const done = (await screen.findByText('Session xi_done')).closest('[data-lody-ingest]') as HTMLElement;
    fireEvent.click(within(done).getByRole('button', { name: '撤销' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认撤销' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).not.toBe('');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('dialog')).toBe(dialog);
  });
});

const handoff = (key: string, status: string, extra: Record<string, unknown> = {}) => ({
  sourceKey: key,
  status,
  sourceVerified: true,
  origin: 'external',
  sourceLabel: '酵种喂养讨论',
  saidAt: '2026-08-29T08:00:00.000Z',
  text: `示例烘焙老师说的话 ${key}`,
  note: '讲到老师对面粉选择的意见',
  fragmentId: null,
  ...extra,
});

function installHandoffs(view: Record<string, unknown>) {
  posts = [];
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      Promise.resolve({ ok: status < 400, status, json: async () => body } as Response);
    if (init?.method === 'POST') {
      posts.push(url);
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return json({ ok: true });
    }
    if (url.endsWith('/wiki/external/tokens')) return json({ tokens: [TOKEN] });
    if (url.endsWith('/wiki/external/ingests')) return json({ ingests: INGESTS });
    if (url.endsWith('/wiki/chronicle-handoffs')) return json(view);
    return json({ error: 'not-found' }, 404);
  }) as unknown as typeof fetch;
  return bodies;
}

describe('the into-Chronicle check list', () => {
  it('lists the turns with their source, marks an unverified one and releases or revokes one by one', async () => {
    const bodies = installHandoffs({
      mode: 'review',
      held: 2,
      rows: [
        handoff('lody:xs_1:0', 'held'),
        handoff('wiki:s:1:5', 'held', { sourceVerified: false, origin: 'backfill', sourceLabel: '烤箱话题' }),
        handoff('lody:xs_1:2', 'written', { fragmentId: 3907 }),
        handoff('lody:xs_1:3', 'dropped', { fragmentId: 3908 }),
      ],
    });
    renderPage();
    const section = (await screen.findByText('转入 Chronicle')).closest('[data-lody-handoffs]') as HTMLElement;
    expect(within(section).getByText('待检查 2')).toBeInTheDocument();
    const [verified, unverified, written] = Array.from(section.querySelectorAll('[data-handoff]')) as HTMLElement[];
    expect(within(verified!).getByText('Lody：酵种喂养讨论')).toBeInTheDocument();
    expect(within(verified!).queryByText('来源未核对')).toBeNull();
    expect(within(unverified!).getByText('来源未核对')).toBeInTheDocument();
    expect(within(unverified!).getByText('烤箱话题')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '片段 #3908' })).toHaveAttribute('href', '/m/chronicle/fragment/3908');
    expect(within(written!).getByRole('link', { name: '片段 #3907' })).toHaveAttribute(
      'href',
      '/m/chronicle/fragment/3907',
    );
    fireEvent.click(within(unverified!).getByRole('button', { name: '放行' }));
    await vi.waitFor(() => expect(posts.some((url) => url.endsWith('/chronicle-handoffs/release'))).toBe(true));
    expect(bodies[0]).toMatchObject({ keys: ['wiki:s:1:5'], requestId: expect.any(String) });
    const revoke = within(written!).getByRole('button', { name: '撤回' });
    await vi.waitFor(() => expect(revoke).not.toBeDisabled());
    fireEvent.click(revoke);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '撤回' }));
    await vi.waitFor(() => expect(posts.some((url) => url.endsWith('/chronicle-handoffs/revoke'))).toBe(true));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const releaseAll = within(section).getByRole('button', { name: '全部放行' });
    await vi.waitFor(() => expect(releaseAll).not.toBeDisabled());
    fireEvent.click(releaseAll);
    await vi.waitFor(() => expect(posts.some((url) => url.endsWith('/chronicle-handoffs/release-all'))).toBe(true));
  });

  it('cannot release all when every held turn is unverified, and asks before dropping all', async () => {
    installHandoffs({ mode: 'review', held: 1, rows: [handoff('wiki:s:1:5', 'held', { sourceVerified: false })] });
    renderPage();
    const section = (await screen.findByText('转入 Chronicle')).closest('[data-lody-handoffs]') as HTMLElement;
    expect(within(section).getByRole('button', { name: '全部放行' })).toBeDisabled();
    fireEvent.click(within(section).getByRole('button', { name: '全部丢弃' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '全部丢弃' }));
    await vi.waitFor(() => expect(posts.some((url) => url.endsWith('/chronicle-handoffs/drop-all'))).toBe(true));
  });

  it('is not shown while the hand-off is off', async () => {
    installHandoffs({ mode: 'off', held: 0, rows: [] });
    renderPage();
    expect(await screen.findByText('Session xi_done')).toBeInTheDocument();
    expect(screen.queryByText('转入 Chronicle')).toBeNull();
  });
});
