import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { PreserveQueryRedirect } from './PreserveQueryRedirect';

function RouteSnoop() {
  const loc = useLocation();
  return <div data-testid="route">{loc.pathname + loc.search}</div>;
}

function renderAt(initial: string, from: string, to: string) {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <Routes>
        <Route path={from} element={<PreserveQueryRedirect to={to} />} />
        <Route path={to} element={<RouteSnoop />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('PreserveQueryRedirect', () => {
  it('carries the query string to the new path — the private-message deep-link lifeline', () => {
    renderAt('/incidents?issue=evt_a', '/incidents', '/issues');
    expect(screen.getByTestId('route')).toHaveTextContent('/issues?issue=evt_a');
  });

  it('redirects a bare path with no query the same way', () => {
    renderAt('/incidents', '/incidents', '/issues');
    expect(screen.getByTestId('route')).toHaveTextContent('/issues');
    expect(screen.getByTestId('route')).not.toHaveTextContent('/issues?');
  });

  it('preserves a multi-param query string in order', () => {
    renderAt('/incidents?issue=evt_a&filter.session=sess_1', '/incidents', '/issues');
    expect(screen.getByTestId('route')).toHaveTextContent('/issues?issue=evt_a&filter.session=sess_1');
  });
});
