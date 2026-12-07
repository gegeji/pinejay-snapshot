import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { panelModulesResponse, type PanelContribution } from '../../../src/shared/contracts/shared/panel';
import ModulePage from './ModulePage';

vi.mock('../pages/wiki/WikiPage', () => ({ default: () => <h1>主题百科页</h1> }));

afterEach(() => vi.restoreAllMocks());

const WIKI_PAGE: PanelContribution = {
  id: 'wiki.page',
  extensionId: 'wiki',
  slot: 'page',
  component: 'wiki.page',
  titleKey: 'wiki.title',
  order: 100,
  route: { path: '/m/wiki', boardRoute: 'wiki' },
};

function renderAt(path: string, modules: { status?: number; contributions?: PanelContribution[] }) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    modules.status && modules.status !== 200
      ? new Response('', { status: modules.status })
      : Response.json(panelModulesResponse(modules.contributions ?? [])),
  );
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/m/:extensionId/*" element={<ModulePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ModulePage', () => {
  it('renders the page an enabled module contributes at that path', async () => {
    renderAt('/m/wiki', { contributions: [WIKI_PAGE] });
    expect(await screen.findByRole('heading', { name: '主题百科页' })).toBeInTheDocument();
    expect(screen.queryByText('模块未启用')).not.toBeInTheDocument();
  });

  it('shows the generic "module not enabled" state when nothing contributes the path', async () => {
    renderAt('/m/wiki', { contributions: [] });
    expect(await screen.findByText('模块未启用')).toBeInTheDocument();
    expect(screen.getByText('这个安装没有启用这个模块，所以没有它的页面和入口。')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '回到总览' })).toHaveAttribute('href', '/');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('主题百科页')).not.toBeInTheDocument();
  });

  it('shows the same state for a path the enabled module does not contribute', async () => {
    renderAt('/m/wiki/other', { contributions: [WIKI_PAGE] });
    expect(await screen.findByText('模块未启用')).toBeInTheDocument();
  });

  describe('a page that owns the paths below it', () => {
    const TREE: PanelContribution = {
      ...WIKI_PAGE,
      route: { path: '/m/wiki', boardRoute: 'wiki', subtree: true },
    };

    it('renders the subtree page for a path below it', async () => {
      renderAt('/m/wiki/daily/2026-01-01', { contributions: [TREE] });
      expect(await screen.findByRole('heading', { name: '主题百科页' })).toBeInTheDocument();
    });

    it('does not take the paths of a page without subtree', async () => {
      renderAt('/m/wiki/daily', { contributions: [WIKI_PAGE] });
      expect(await screen.findByText('模块未启用')).toBeInTheDocument();
    });
  });

  it('says the list could not be read, not that the module is off, when the read fails', async () => {
    renderAt('/m/wiki', { status: 500 });
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取模块列表，请刷新页面重试。');
    await waitFor(() => expect(screen.queryByText('模块未启用')).not.toBeInTheDocument());
  });
});
