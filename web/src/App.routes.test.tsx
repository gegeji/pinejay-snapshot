import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import App from './App';

const { probePage, outletModule, session } = vi.hoisted(() => ({
  session: { current: { loading: false, authenticated: true } },
  probePage: async (page: string) => {
    const React = await import('react');
    const { useLocation } = await import('react-router-dom');
    function RouteProbe() {
      const location = useLocation();
      return React.createElement(
        'div',
        { 'data-testid': 'route', 'data-page': page },
        `${location.pathname}${location.search}${location.hash}`,
      );
    }
    return { default: RouteProbe };
  },
  outletModule: async () => {
    const { Outlet } = await import('react-router-dom');
    return { default: Outlet };
  },
}));

vi.mock('./lib/session-context', () => ({
  useSessionContext: () => session.current,
}));
vi.mock('./components/AppLayout', () => outletModule());
vi.mock('./pages/memory/MemoryLayout', () => outletModule());
vi.mock('./pages/OverviewPage', () => probePage('overview'));
vi.mock('./pages/agents/AgentsLayout', async () => ({
  ...(await outletModule()),
  AgentsIndex: (await probePage('agents')).default,
  AgentHome: (await probePage('agent')).default,
}));
vi.mock('./pages/agents/AgentConversationPage', () => probePage('agent-conversation'));
vi.mock('./pages/agents/AgentRunsPage', () => probePage('agent-runs'));
vi.mock('./pages/agents/AgentRunPage', () => probePage('agent-run'));
vi.mock('./hooks/useSnapshotV2', () => ({
  useSnapshotV2: () => ({
    loading: false,
    data: {
      entities: {
        agentGroups: [{ id: 'g1', name: 'Agent', folder: 'g1', archived: false }],
        sessions: [
          { id: 'sess_1', agentGroupId: 'g1', channelType: 'telegram' },
          { id: 'bg_1', agentGroupId: 'g1', channelType: null },
        ],
      },
    },
  }),
}));
vi.mock('./pages/GroupsPage', () => probePage('groups'));
vi.mock('./pages/GroupConfigPage', () => probePage('group-config'));
vi.mock('./pages/memory/MemoryLibraryPage', () => probePage('memory-library'));
vi.mock('./pages/review-runs/ReviewRunsPage', () => probePage('review-runs'));
vi.mock('./pages/review-runs/ReviewRunPage', () => probePage('review-run'));
vi.mock('./pages/ProblemsPage', () => probePage('problems'));
vi.mock('./panel/ModulePage', () => probePage('module'));

async function landAt(entry: string): Promise<HTMLElement> {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <App />
    </MemoryRouter>,
  );
  return screen.findByTestId('route');
}

describe('module pages', () => {
  it('serves any module path under /m/<extensionId>', async () => {
    expect(await landAt('/m/wiki')).toHaveAttribute('data-page', 'module');
  });
});

describe('the old chronicle address', () => {
  it.each([
    ['/chronicle', '/m/chronicle'],
    ['/chronicle/timeline', '/m/chronicle/timeline'],
    ['/chronicle/entity/7?as_of=2026-01-01#statement-3', '/m/chronicle/entity/7?as_of=2026-01-01#statement-3'],
    ['/chronicle/system-checks/12?tab=raw', '/m/chronicle/system-checks/12?tab=raw'],
    ['/chronicle/audit?status=resolved', '/m/chronicle/audit?status=resolved'],
  ])('moves %s to %s with its query and anchor', async (from, to) => {
    const route = await landAt(from);
    expect(route).toHaveAttribute('data-page', 'module');
    expect(route.textContent).toBe(to);
  });
});

describe('review runs', () => {
  it('serves the review run list under /review-runs', async () => {
    expect(await landAt('/review-runs')).toHaveAttribute('data-page', 'review-runs');
  });

  it('serves one run under /review-runs/:runId', async () => {
    const run = await landAt('/review-runs/20261025-015931');
    expect(run).toHaveAttribute('data-page', 'review-run');
    expect(run.textContent).toBe('/review-runs/20261025-015931');
  });
});

describe('retired pages', () => {
  it.each(['/outcomes', '/outcomes?run=evt_1', '/outcomes/review-run-1', '/reviews?run=7'])(
    'sends the retired session-review page %s to problems',
    async (path) => {
      const route = await landAt(path);
      expect(route).toHaveAttribute('data-page', 'problems');
      expect(route.textContent).toBe('/problems');
    },
  );
});

describe('retired and merged routes', () => {
  it('sends the retired tasks page to the overview', async () => {
    const route = await landAt('/tasks?id=task_1');
    expect(route).toHaveAttribute('data-page', 'overview');
    expect(route.textContent?.startsWith('/?')).toBe(true);
  });

  it('opens a session detail path as the conversation under its agent and keeps its view-state params', async () => {
    const route = await landAt('/sessions/sess_1?tab=activity&issue=issue-v1-x');
    expect(route).toHaveAttribute('data-page', 'agent-conversation');
    expect(route.textContent).toBe('/agents/g1/sessions/sess_1?tab=activity&issue=issue-v1-x');
  });

  it('opens a /sessions?session= link under its agent with its message anchor', async () => {
    const route = await landAt('/sessions?session=sess_1&messageId=m1');
    expect(route).toHaveAttribute('data-page', 'agent-conversation');
    expect(route.textContent).toBe('/agents/g1/sessions/sess_1?messageId=m1');
  });

  it('opens a background session as a run', async () => {
    const route = await landAt('/sessions?session=bg_1');
    expect(route).toHaveAttribute('data-page', 'agent-run');
    expect(route.textContent).toBe('/agents/g1/runs/bg_1');
  });

  it('sends the bare conversation workbench to the agents list', async () => {
    expect(await landAt('/sessions')).toHaveAttribute('data-page', 'agents');
  });

  it('serves the runs table and one run with or without a task', async () => {
    expect(await landAt('/agents/g1/runs')).toHaveAttribute('data-page', 'agent-runs');
  });

  it('moves the old group query parameter into the group config path', async () => {
    const route = await landAt('/group-config?group=chronicle_auditor');
    expect(route).toHaveAttribute('data-page', 'group-config');
    expect(route.textContent).toBe('/groups/chronicle_auditor/config');
  });

  it('sends the old group config address without a group to the groups list', async () => {
    const route = await landAt('/group-config');
    expect(route).toHaveAttribute('data-page', 'groups');
    expect(route.textContent).toBe('/groups');
  });

  it('sends the retired memory audit pages to the memory library and keeps the query', async () => {
    const list = await landAt('/memory/audits?days=7');
    expect(list).toHaveAttribute('data-page', 'memory-library');
    expect(list.textContent).toBe('/memory?days=7');
  });

  it('sends a retired memory audit dossier link to the memory library', async () => {
    const detail = await landAt('/memory/audits/task_1?from=telegram');
    expect(detail).toHaveAttribute('data-page', 'memory-library');
    expect(detail.textContent).toBe('/memory?from=telegram');
  });

  it('mounts the group config view under the group path', async () => {
    const route = await landAt('/groups/chronicle_auditor/config');
    expect(route).toHaveAttribute('data-page', 'group-config');
    expect(route.textContent).toBe('/groups/chronicle_auditor/config');
  });
});

describe('protected pages while the session is being probed', () => {
  afterEach(() => {
    session.current = { loading: false, authenticated: true };
    window.localStorage.clear();
  });

  function renderAt(entry: string) {
    render(
      <MemoryRouter initialEntries={[entry]}>
        <App />
      </MemoryRouter>,
    );
  }

  it('starts the page at once in a browser that was signed in last time', async () => {
    window.localStorage.setItem('nanoclaw-signed-in', '1');
    session.current = { loading: true, authenticated: false };
    renderAt('/m/chronicle/entities');
    expect(await screen.findByTestId('route')).toHaveAttribute('data-page', 'module');
  });

  it('keeps the page back behind the shell skeleton in a browser with no sign-in on record', () => {
    session.current = { loading: true, authenticated: false };
    renderAt('/m/chronicle/entities');
    expect(screen.queryByTestId('route')).toBeNull();
    expect(screen.getByTestId('shell-skeleton')).toBeInTheDocument();
  });

  it('leaves for the login page when the probe finds no session, whatever the browser remembered', () => {
    window.localStorage.setItem('nanoclaw-signed-in', '1');
    session.current = { loading: false, authenticated: false };
    renderAt('/m/chronicle/entities');
    expect(screen.queryByTestId('route')).toBeNull();
  });
});
