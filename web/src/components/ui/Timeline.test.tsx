import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { StateChange, Timeline } from './Timeline';

describe('Timeline', () => {
  it('writes each entry as one row with a dot, the event and the time', () => {
    render(
      <Timeline
        label="状态记录"
        entries={[
          { id: 'a', tone: 'idle', event: '登记', time: '09:12' },
          { id: 'b', tone: 'warning', event: '改为待批准', detail: '方案已提交审批', time: '09:40' },
        ]}
      />,
    );
    const rows = within(screen.getByRole('list', { name: '状态记录' })).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('登记');
    expect(rows[0]).toHaveTextContent('09:12');
    expect(rows[0].querySelector('[data-status-dot="idle"]')).not.toBeNull();
    expect(rows[1].querySelector('[data-status-dot="warning"]')).not.toBeNull();
    expect(rows[1]).toHaveTextContent('方案已提交审批');
  });

  it('adds no second line when an entry has no detail', () => {
    render(<Timeline entries={[{ id: 'a', tone: 'info', event: '开始', time: '今天' }]} />);
    const row = screen.getByRole('listitem');
    expect(row).toHaveTextContent('开始今天');
    expect(row.querySelectorAll('[data-timeline-entry] > div')).toHaveLength(2);
  });

  it('renders nothing for an empty record', () => {
    const { container } = render(<Timeline entries={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('StateChange', () => {
  it('shows the old state, an arrow icon and the new state, with the current one in purple', () => {
    const { container } = render(<StateChange from="待实现" to="实现中" currentIsNew />);
    expect(screen.getByText('待实现').closest('[data-state-capsule]')).toHaveAttribute(
      'data-state-capsule',
      'previous',
    );
    expect(screen.getByText('实现中').closest('[data-state-capsule]')).toHaveAttribute('data-state-capsule', 'current');
    const arrow = container.querySelector('svg[data-state-arrow] path');
    expect(arrow).toHaveAttribute('d', 'M5 12h14M13 6l6 6-6 6');
  });

  it('writes a first state with its lead and no arrow', () => {
    const { container } = render(<StateChange lead="登记为" to="待分诊" />);
    expect(screen.getByText('登记为')).toBeInTheDocument();
    expect(screen.getByText('待分诊').closest('[data-state-capsule]')).toHaveAttribute(
      'data-state-capsule',
      'previous',
    );
    expect(container.querySelector('svg')).toBeNull();
  });
});
