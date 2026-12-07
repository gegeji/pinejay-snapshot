import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { __resetQueryCacheForTest } from '../../lib/queryCache';
import WikiPage from './WikiPage';

afterEach(() => {
  vi.restoreAllMocks();
  __resetQueryCacheForTest();
});

const CITATION = {
  id: 'cit_x',
  number: 1,
  kind: 'external',
  title: 'Invented paper reading',
  status: 'valid',
  at: '2026-11-20T08:00:30.000Z',
};

const PAGE = {
  id: 'pg_gpu',
  title: 'Invented GPU search',
  subtitle: null,
  version: 3,
  backfilled: false,
  createdAt: '2026-11-20T08:41:00.000Z',
  updatedAt: '2026-11-20T08:42:00.000Z',
  changeCount: 2,
  sections: [
    {
      id: 'sec_lead',
      heading: null,
      version: 1,
      paragraphs: [
        {
          id: 'blk_1',
          version: 1,
          handEdited: false,
          segments: [{ text: 'The graph stays on SSD.' }, { citation: CITATION }],
        },
      ],
    },
  ],
  questions: [],
  citations: [CITATION],
  allCitations: [CITATION],
  related: [],
  sidebar: {
    talked: 1,
    mentions: [
      {
        at: '2026-11-20T08:41:00.000Z',
        channels: ['Lody'],
        books: [],
        summaries: ['Lead'],
        conversation: null,
        snapshot: { snapshotId: 'xs_1' },
      },
    ],
    neighborhood: [],
  },
};

const DETAIL = {
  kind: 'external',
  citation: CITATION,
  channel: 'Lody',
  sessionTitle: 'Invented paper reading',
  at: '2026-11-20T08:00:30.000Z',
  turns: [
    {
      role: 'assistant',
      author: 'Claude',
      text: 'Only PQ codes sit in GPU memory.',
      timestamp: '2026-11-20T08:00:30.000Z',
    },
  ],
  snapshotId: 'xs_1',
  link: 'lody://session/invented-session?workspace=invented-ws',
};

const SNAPSHOT = {
  snapshotId: 'xs_1',
  channel: 'Lody',
  sessionTitle: 'Invented paper reading',
  link: 'lody://session/invented-session?workspace=invented-ws',
  version: 1,
  submittedAt: '2026-11-20T08:41:00.000Z',
  turns: [
    {
      position: 0,
      role: 'assistant',
      author: 'Claude',
      text: 'Only PQ codes sit in GPU memory.',
      at: '2026-11-20T08:00:30.000Z',
      basis: false,
      skippedBefore: 0,
      citedBy: [
        {
          citationId: 'cit_x',
          pageId: 'pg_gpu',
          pageTitle: 'Invented GPU search',
          section: null,
          sentence: 'The graph stays on SSD.',
        },
      ],
    },
    {
      position: 1,
      role: 'user',
      author: 'You',
      text: 'Record this in the wiki.',
      at: '2026-11-20T08:40:00.000Z',
      basis: true,
      skippedBefore: 6,
      citedBy: [],
    },
  ],
  uses: [
    {
      citationId: 'cit_x',
      pageId: 'pg_gpu',
      pageTitle: 'Invented GPU search',
      section: null,
      sentence: 'The graph stays on SSD.',
    },
  ],
};

function installFetch() {
  globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      Promise.resolve({ ok: status < 400, status, json: async () => body } as Response);
    if (url.includes('/wiki/pages/pg_gpu/suggestions')) return json({ suggestions: [], enabled: true });
    if (url.includes('/wiki/pages/pg_gpu')) return json(PAGE);
    if (url.includes('/wiki/citations/cit_x')) return json(DETAIL);
    if (url.includes('/wiki/external/snapshots/xs_1')) return json(SNAPSHOT);
    return json({ error: 'not-found' }, 404);
  }) as unknown as typeof fetch;
}

function renderAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <WikiPage />
    </MemoryRouter>,
  );
}

describe('a page citing a Lody conversation', () => {
  it('opens the saved turns in place with the snapshot and the session in Lody', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_gpu');
    fireEvent.click((await screen.findAllByRole('button', { name: '出处 1' }))[0]!);
    const card = (await screen.findByText('Only PQ codes sit in GPU memory.')).closest(
      '[data-citation-panel]',
    ) as HTMLElement;
    expect(within(card).getByText('Lody')).toBeInTheDocument();
    expect(within(card).getByText(/Invented paper reading/)).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: /完整快照/ })).toHaveAttribute(
      'href',
      '/m/wiki?snapshot=xs_1&from=pg_gpu',
    );
    expect(within(card).getByRole('link', { name: /在 Lody 中打开/ })).toHaveAttribute(
      'href',
      'lody://session/invented-session?workspace=invented-ws',
    );
    expect(screen.getByRole('link', { name: /回到这段对话/ })).toHaveAttribute(
      'href',
      '/m/wiki?snapshot=xs_1&from=pg_gpu',
    );
  });

  it('shows the snapshot with the cited turn, the request as the basis and the turns left out', async () => {
    installFetch();
    renderAt('/m/wiki?snapshot=xs_1&from=pg_gpu');
    const cited = (await screen.findByText('Only PQ codes sit in GPU memory.')).closest(
      '[data-snapshot-turn]',
    ) as HTMLElement;
    expect(cited.className).toContain('bg-item-current');
    expect(within(cited).getByText('被“导语”引用')).toBeInTheDocument();
    const basis = screen.getByText('Record this in the wiki.').closest('[data-snapshot-turn]') as HTMLElement;
    expect(within(basis).getByText('写入依据')).toBeInTheDocument();
    expect(screen.getByText('这里有 6 轮没有导入')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /在 Lody 中打开/ })).toHaveAttribute(
      'href',
      'lody://session/invented-session?workspace=invented-ws',
    );
  });
});
