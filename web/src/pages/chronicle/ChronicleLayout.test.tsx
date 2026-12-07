import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import ChronicleLayout from './ChronicleLayout';

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/m/chronicle" element={<ChronicleLayout />}>
          <Route path="chat" element={<div>chat-outlet</div>} />
          <Route path="timeline" element={<div>timeline-outlet</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('ChronicleLayout', () => {
  it('renders the active page directly without the retired horizontal nav', () => {
    renderAt('/m/chronicle/timeline');
    expect(screen.queryByRole('navigation', { name: '史库视图' })).not.toBeInTheDocument();
    expect(screen.getByText('timeline-outlet')).toBeInTheDocument();
  });

  it('keeps the same content boundary on a different chronicle route', () => {
    renderAt('/m/chronicle/chat');
    expect(screen.queryByRole('navigation', { name: '史库视图' })).not.toBeInTheDocument();
    expect(screen.getByText('chat-outlet')).toBeInTheDocument();
  });
});
