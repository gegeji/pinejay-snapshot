import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { EntityLink } from './EntityLink';

function RouteSnoop() {
  const loc = useLocation();
  return <div data-testid="route">{loc.pathname + loc.search}</div>;
}

function renderAt(initial: string, node: React.ReactNode) {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      {node}
      <RouteSnoop />
    </MemoryRouter>,
  );
}

describe('EntityLink cross-lens navigation', () => {
  it('renders button with data-entity-kind + data-entity-id', () => {
    renderAt(
      '/issues',
      <EntityLink kind="session" id="sess_x">
        session: sess_x
      </EntityLink>,
    );
    const btn = screen.getByRole('button', { name: /session: sess_x/ });
    expect(btn).toHaveAttribute('data-entity-kind', 'session');
    expect(btn).toHaveAttribute('data-entity-id', 'sess_x');
  });

  it('session kind → /sessions/<id> (path segment, no id/from query — SessionDetailPage is a page, not a filtered list)', async () => {
    const user = userEvent.setup();
    renderAt(
      '/issues?id=evt_a',
      <EntityLink kind="session" id="sess_x" fromEventId="evt_a">
        session: sess_x
      </EntityLink>,
    );
    await user.click(screen.getByRole('button'));
    expect(screen.getByTestId('route')).toHaveTextContent('/sessions/sess_x');
  });

  it('event kind → /problems?id=…', async () => {
    const user = userEvent.setup();
    renderAt('/sessions', <EntityLink kind="event" id="evt_c" />);
    await user.click(screen.getByRole('button'));
    expect(screen.getByTestId('route')).toHaveTextContent('/problems?id=evt_c');
  });

  it('agent_group kind → /groups/<id> (path segment, no id/from query)', async () => {
    const user = userEvent.setup();
    renderAt('/issues', <EntityLink kind="agent_group" id="chronicle" fromEventId="evt_a" />);
    await user.click(screen.getByRole('button'));
    expect(screen.getByTestId('route')).toHaveTextContent('/groups/chronicle');
  });

  it('issue kind → /problems/:key', async () => {
    const user = userEvent.setup();
    renderAt('/', <EntityLink kind="issue" id="issue-v1-feed" fromEventId="evt_a" />);
    await user.click(screen.getByRole('button'));
    expect(screen.getByTestId('route')).toHaveTextContent('/problems/issue-v1-feed');
    expect(screen.getByRole('button')).toHaveAttribute('data-issue-key', 'issue-v1-feed');
  });

  it('omits from= when fromEventId is null', async () => {
    const user = userEvent.setup();
    renderAt('/sessions', <EntityLink kind="event" id="evt_c" fromEventId={null} />);
    await user.click(screen.getByRole('button'));
    expect(screen.getByTestId('route').textContent).toBe('/problems?id=evt_c');
  });
});
