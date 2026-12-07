import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import ChronicleModulePage from './ChronicleModulePage';

const { probePage, outletModule } = vi.hoisted(() => ({
  probePage: async (page: string) => {
    const React = await import('react');
    const { useLocation } = await import('react-router-dom');
    function RouteProbe() {
      const location = useLocation();
      return React.createElement(
        'div',
        { 'data-testid': 'route', 'data-page': page },
        `${location.pathname}${location.search}`,
      );
    }
    return { default: RouteProbe };
  },
  outletModule: async () => {
    const { Outlet } = await import('react-router-dom');
    return { default: Outlet };
  },
}));

vi.mock('./ChronicleLayout', () => outletModule());
vi.mock('./DraftsPage', () => probePage('drafts'));
vi.mock('./AuditPage', () => probePage('clarifications'));
vi.mock('./CheckIssuePage', () => probePage('clarification'));
vi.mock('./ChecksPage', () => probePage('checks'));
vi.mock('./EntityListPage', () => probePage('entities'));
vi.mock('../ProblemsPage', () => probePage('problems'));

async function landAt(entry: string): Promise<HTMLElement> {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/m/:extensionId/*" element={<ChronicleModulePage />} />
        <Route path="/problems" element={<ChronicleProblemsProbe />} />
      </Routes>
    </MemoryRouter>,
  );
  return screen.findByTestId('route');
}

function ChronicleProblemsProbe() {
  return <div data-testid="route" data-page="problems" />;
}

describe('Chronicle module page routes', () => {
  it('opens the draft submission page from its navigation path', async () => {
    expect(await landAt('/m/chronicle/drafts')).toHaveAttribute('data-page', 'drafts');
  });

  it('lands on the entity list from the module root', async () => {
    const route = await landAt('/m/chronicle');
    expect(route).toHaveAttribute('data-page', 'entities');
    expect(route.textContent).toBe('/m/chronicle/entities');
  });

  it('sends the retired places page to the entity list filtered to places', async () => {
    const route = await landAt('/m/chronicle/places');
    expect(route).toHaveAttribute('data-page', 'entities');
    expect(route.textContent).toBe('/m/chronicle/entities?type=place');
  });

  it('sends a path the module does not have to problems, like the old route table did', async () => {
    expect(await landAt('/m/chronicle/nothing-here')).toHaveAttribute('data-page', 'problems');
  });

  it('serves the clarification request list and detail under /m/chronicle/clarifications', async () => {
    expect(await landAt('/m/chronicle/clarifications?status=open')).toHaveAttribute('data-page', 'clarifications');
  });

  it('redirects the old clarification list path without losing the query', async () => {
    const route = await landAt('/m/chronicle/audit?status=resolved');
    expect(route).toHaveAttribute('data-page', 'clarifications');
    expect(route.textContent).toBe('/m/chronicle/clarifications?status=resolved');
  });

  it('moves an old issue link to the clarification detail and keeps ?run=', async () => {
    const route = await landAt('/m/chronicle/checks/issues/12?run=7');
    expect(route).toHaveAttribute('data-page', 'clarification');
    expect(route.textContent).toBe('/m/chronicle/clarifications/12?run=7');
  });

  it('moves the old system checks list to system-checks with its query', async () => {
    const list = await landAt('/m/chronicle/checks?entity_id=ent_1');
    expect(list).toHaveAttribute('data-page', 'checks');
    expect(list.textContent).toBe('/m/chronicle/system-checks?entity_id=ent_1');
  });

  it.each([
    '/m/chronicle/system-checks/7',
    '/m/chronicle/system-checks/runs',
    '/m/chronicle/system-checks/findings/3',
    '/m/chronicle/checks/7?tab=raw',
    '/m/chronicle/auditor-run/5',
    '/m/chronicle/auditor-runs/5?from=digest',
  ])('sends the retired check record path %s to system checks', async (path) => {
    const route = await landAt(path);
    expect(route).toHaveAttribute('data-page', 'checks');
    expect(route.textContent).toBe('/m/chronicle/system-checks');
  });

  it.each(['/m/chronicle/auditor-runs', '/m/chronicle/record-audit', '/m/chronicle/relation-audit'])(
    'sends the retired list %s to system checks with its query',
    async (path) => {
      const route = await landAt(`${path}?kind=deep`);
      expect(route).toHaveAttribute('data-page', 'checks');
      expect(route.textContent).toBe('/m/chronicle/system-checks?kind=deep');
    },
  );
});
