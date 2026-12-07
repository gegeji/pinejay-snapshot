import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { RelatedIssues } from './checkShared';
import { webI18n } from '../../i18n';

afterEach(() => vi.unstubAllGlobals());

function stubRows(rows: Array<Record<string, unknown>>) {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ ok: true, payload: { columns: ['id', 'question'], rows } }), { status: 200 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('RelatedIssues', () => {
  it('quotes a single open request in one warning line and links to its issue page', async () => {
    await webI18n.changeLanguage('zh-CN');
    const fetchMock = stubRows([{ id: 1382, question: '「示例并」和「示例秉」是同一个吗？' }]);
    render(
      <MemoryRouter>
        <RelatedIssues kind="fragment" id="3510" />
      </MemoryRouter>,
    );
    const link = await screen.findByRole('link', { name: '查看核查' });
    expect(link).toHaveAttribute('href', '/m/chronicle/clarifications/1382');
    expect(screen.getByText('1 条核查发现待处理：「示例并」和「示例秉」是同一个吗？')).toBeInTheDocument();
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain('status=active&limit=50&fragment_id=3510');
  });
  it('counts every open request from the server total and links to the list narrowed to the record', async () => {
    await webI18n.changeLanguage('zh-CN');
    stubRows(Array.from({ length: 50 }, (_, i) => ({ id: i + 1, question: `问题 ${i + 1}`, total_count: 73 })));
    render(
      <MemoryRouter>
        <RelatedIssues kind="entity" id="9" />
      </MemoryRouter>,
    );
    const link = await screen.findByRole('link', { name: '查看核查' });
    expect(link).toHaveAttribute('href', '/m/chronicle/clarifications?entity_id=9');
    expect(screen.getByText('73 条核查发现待处理')).toBeInTheDocument();
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });
  it('does not query for a zero record id', () => {
    const fetchMock = stubRows([]);
    render(
      <MemoryRouter>
        <RelatedIssues kind="entity" id="0" />
      </MemoryRouter>,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('renders nothing when no open request names the record', async () => {
    stubRows([]);
    const { container } = render(
      <MemoryRouter>
        <RelatedIssues kind="entity" id="5" />
      </MemoryRouter>,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(container).toBeEmptyDOMElement();
  });
});
