import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AppLayout from '../components/AppLayout';
import { SnapshotEmbed } from '../components/SnapshotEmbed';
import { Severity } from '../components/ui/Severity';
import { SessionRow } from '../components/runtime-board/SessionRow';
import { EventDetailView } from '../components/runtime-board/EventDetailView';
import type { RuntimeBoardShellSnapshot } from '../types-snapshot-v2';
import type { RuntimeEventSeverity } from '../../../src/shared/contracts/shared/runtime-event-kinds';

function fixtureSnapshot(): RuntimeBoardShellSnapshot {
  return {
    generatedAt: '2026-05-16T16:00:00.000Z',
    schemaVersion: 2,
    view: 'shell',
    entities: { agentGroups: [], sessions: [] },
    taskLabels: { 'task-1': 'Morning digest' },
    taskRefs: {
      'task-1': {
        sessionId: 'sess-1',
        agentGroupId: 'group-1',
        seriesId: null,
        status: 'completed',
        kind: null,
        labelSource: 'prompt',
      },
    },
    summary: {
      incidents: { critical: 0, error: 0, warn: 0, info: 0 },
      sessions: { running: 0, idle: 0, stuck: 0, error: 0, dormant: 0, active: 0, attention: 0, total: 0 },
      tasks: { running: 0, due: 0, upcoming: 0, failed: 0, paused: 0, completed: 0 },
      readErrors: 0,
    },
    usage: {
      windowHours: 24,
      total: { tokensIn: 0, tokensOut: 0, costUsd: 0, costKnown: false, estimatedCostUsd: 0, turnCount: 0 },
      byActor: [],
      readError: null,
    },
    readErrors: [],
  };
}

const NOW = new Date('2026-05-16T16:43:00Z');

describe('snapshot script embed', () => {
  beforeEach(() => {
    document.getElementById('nanoclaw-snapshot')?.remove();
  });

  it('embeds <script id="nanoclaw-snapshot" type="application/json"> as body firstChild', () => {
    render(<SnapshotEmbed snapshot={fixtureSnapshot()} />);
    const el = document.body.firstElementChild as HTMLScriptElement | null;
    expect(el?.id).toBe('nanoclaw-snapshot');
    expect(el?.tagName).toBe('SCRIPT');
    expect(el?.getAttribute('type')).toBe('application/json');
    expect(el?.getAttribute('data-schema-version')).toBe('2');
  });

  it('serializes the shell snapshot to parseable JSON and names its view', () => {
    render(<SnapshotEmbed snapshot={fixtureSnapshot()} />);
    const el = document.getElementById('nanoclaw-snapshot');
    const parsed = JSON.parse(el?.textContent ?? '');
    expect(parsed).toHaveProperty('entities.sessions');
    expect(parsed).toHaveProperty('summary');
    expect(parsed.taskLabels).toEqual({ 'task-1': 'Morning digest' });
    expect(parsed.taskRefs['task-1']).toMatchObject({ sessionId: 'sess-1', agentGroupId: 'group-1' });
    expect(el?.getAttribute('data-view')).toBe('shell');
  });

  it('updates data-generated-at on each new snapshot', () => {
    const { rerender } = render(<SnapshotEmbed snapshot={fixtureSnapshot()} />);
    expect(document.getElementById('nanoclaw-snapshot')?.getAttribute('data-generated-at')).toBe(
      '2026-05-16T16:00:00.000Z',
    );
    const next = fixtureSnapshot();
    next.generatedAt = '2026-05-16T16:00:05.000Z';
    rerender(<SnapshotEmbed snapshot={next} />);
    expect(document.getElementById('nanoclaw-snapshot')?.getAttribute('data-generated-at')).toBe(
      '2026-05-16T16:00:05.000Z',
    );
  });

  it('marks the embed and logs when the snapshot cannot be serialized, keeping the last good copy', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { rerender } = render(<SnapshotEmbed snapshot={fixtureSnapshot()} />);
      const el = document.getElementById('nanoclaw-snapshot');
      const before = el?.textContent;
      const broken = fixtureSnapshot();
      (broken as unknown as { loop: unknown }).loop = broken;
      broken.generatedAt = '2026-05-16T16:00:09.000Z';
      rerender(<SnapshotEmbed snapshot={broken} />);
      expect(el?.getAttribute('data-serialize-error')).toMatch(/circular/i);
      expect(el?.textContent).toBe(before);
      expect(el?.getAttribute('data-generated-at')).toBe('2026-05-16T16:00:00.000Z');
      expect(error).toHaveBeenCalledOnce();

      rerender(<SnapshotEmbed snapshot={fixtureSnapshot()} />);
      expect(el?.hasAttribute('data-serialize-error')).toBe(false);
    } finally {
      error.mockRestore();
    }
  });

  it('snapshot=null leaves previous content untouched (no embed update)', () => {
    const { rerender } = render(<SnapshotEmbed snapshot={fixtureSnapshot()} />);
    const before = document.getElementById('nanoclaw-snapshot')?.textContent;
    rerender(<SnapshotEmbed snapshot={null} />);
    expect(document.getElementById('nanoclaw-snapshot')?.textContent).toBe(before);
  });
});

describe('Severity triple-channel contract', () => {
  const LEVELS: RuntimeEventSeverity[] = ['info', 'warn', 'error', 'critical'];
  for (const level of LEVELS) {
    it(`<Severity level=${level}> exposes data-severity + sr-only label + aria-hidden icon`, () => {
      const { container } = render(<Severity level={level} label={level} />);
      const root = container.querySelector(`[data-severity="${level}"]`);
      expect(root).not.toBeNull();
      const sr = container.querySelector('.sr-only');
      expect(sr?.textContent).toBe(`severity: ${level}`);
      const hidden = container.querySelector('[aria-hidden="true"]');
      expect(hidden).not.toBeNull();
    });
  }
});

describe('required row data-* attrs', () => {
  it('SessionRow carries session/agent-group/status', () => {
    const { container } = render(
      <SessionRow
        session={{
          id: 'sess_x',
          agentGroupId: 'chronicle',
          heartbeat: { exists: true, mtime: new Date(NOW.getTime() - 30_000).toISOString(), stale: false },
        }}
        selected={false}
        onSelect={() => {}}
        now={NOW}
      />,
    );
    const row = container.querySelector('[data-session-id]')!;
    expect(row).toHaveAttribute('data-session-id', 'sess_x');
    expect(row).toHaveAttribute('data-agent-group-id', 'chronicle');
    expect(row).toHaveAttribute('data-status', 'running');
  });
});

describe('data-health-status', () => {
  it('SessionRow exposes heartbeat state as data-health-status', () => {
    const session = {
      id: 'sess_test',
      agentGroupId: 'g1',
      heartbeat: {
        exists: true,
        mtime: new Date(NOW.getTime() - 1_000).toISOString(),
        stale: false,
      },
    };
    const { container } = render(
      <SessionRow session={session as any} selected={false} onSelect={() => {}} now={NOW} />,
    );
    const row = container.querySelector('[data-session-id="sess_test"]');
    expect(row).not.toBeNull();
    expect(row!.getAttribute('data-health-status')).toBe('live');
  });
});

describe('drawer body attrs', () => {
  it('renders data-throw-site for delivery events with throwSite', () => {
    const evt = {
      id: 'evt_1',
      kind: 'delivery.permanent-cancelled',
      severity: 'error' as const,
      occurredAt: new Date().toISOString(),
      agentGroupId: 'g1',
      sessionId: 'sess_1',
      taskId: null,
      causationId: null,
      summary: 'cancelled',
      detail: {
        throwSite: 'delivery.ts:142',
        errorClass: 'EngagementError',
        reason: 'channel-not-engaged',
      },
    };
    const { container } = render(<EventDetailView event={evt as any} />);
    expect(container.querySelector('[data-throw-site="delivery.ts:142"]')).not.toBeNull();
  });

  it('renders data-retry-timeline list with one li per attempt', () => {
    const evt = {
      id: 'evt_2',
      kind: 'delivery.permanent-cancelled',
      severity: 'error' as const,
      occurredAt: new Date().toISOString(),
      agentGroupId: 'g1',
      sessionId: 'sess_1',
      taskId: null,
      causationId: null,
      summary: 'cancelled',
      detail: {
        throwSite: 'delivery.ts:142',
        attempts: [
          { attempt: 1, at: '2026-05-17T10:00:00Z', delayMs: 0, error: 'EngagementError' },
          { attempt: 2, at: '2026-05-17T10:00:05Z', delayMs: 5_000, error: 'EngagementError' },
          { attempt: 3, at: '2026-05-17T10:00:35Z', delayMs: 30_000, error: 'EngagementError' },
        ],
      },
    };
    const { container } = render(<EventDetailView event={evt as any} />);
    const timeline = container.querySelector('[data-retry-timeline]');
    expect(timeline).not.toBeNull();
    expect(timeline!.querySelectorAll('li').length).toBe(3);
  });
});

describe('aria-live polite region', () => {
  it('AppLayout renders polite aria-live region for announcements', () => {
    const { container } = render(
      <MemoryRouter>
        <AppLayout />
      </MemoryRouter>,
    );
    const live = container.querySelector('[aria-live="polite"][role="status"]');
    expect(live).not.toBeNull();
    expect(live!.classList.contains('sr-only')).toBe(true);
  });
});
