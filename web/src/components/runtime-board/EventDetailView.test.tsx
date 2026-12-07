import { afterEach, describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { webI18n } from '../../i18n';
import { EventDetailView } from './EventDetailView';
import type { EventView } from '../../types-events';

afterEach(async () => {
  await webI18n.changeLanguage('zh-CN');
});

function makeEvent(kind: string, detail: Record<string, unknown>, overrides: Partial<EventView> = {}): EventView {
  return {
    id: 'evt_test',
    kind,
    severity: 'error',
    occurredAt: '2026-05-16T16:00:00Z',
    agentGroupId: null,
    sessionId: null,
    taskId: null,
    causationId: null,
    summary: 'test',
    detail,
    ...overrides,
  };
}

describe('EventDetailView kind dispatch', () => {
  it('keeps explicit-empty field matching and raw remainder stable while changing locale', async () => {
    const { container } = render(
      <EventDetailView
        event={makeEvent('container.exited', {
          code: 7,
          durationMs: null,
          incarnationId: 'raw-incarnation',
          raw_extra: { message: '原始诊断 <value>', count: 3 },
        })}
      />,
    );
    const fields = [...container.querySelectorAll('dt')];
    expect(screen.getAllByText('持续时间')).toHaveLength(1);
    expect(screen.getByText('空值')).toBeInTheDocument();
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getAllByText('Duration')).toHaveLength(1);
    expect(screen.getByText('Null')).toBeInTheDocument();
    expect(screen.getByText('Unmapped fields')).toBeInTheDocument();
    expect(screen.getByText('原始诊断 <value>')).toBeInTheDocument();
    expect(screen.getByText('raw-incarnation')).toBeInTheDocument();
    expect([...container.querySelectorAll('dt')]).toEqual(fields);
    expect(container.querySelector('[data-event-detail-kind]')).toHaveAttribute(
      'data-event-detail-kind',
      'container.exited',
    );
  });

  it('container.killed surfaces reason + age + ceiling + overage when age > budget', () => {
    render(
      <EventDetailView
        event={makeEvent('container.killed', {
          reason: 'absolute-ceiling',
          ageMs: 65_000,
          ceilingMs: 60_000,
          toleranceMs: 2_000,
          incarnationId: 'inc_42',
        })}
      />,
    );
    expect(screen.getByText('原因')).toBeInTheDocument();
    expect(screen.getByText('absolute-ceiling')).toBeInTheDocument();
    expect(screen.getByText('运行时长')).toBeInTheDocument();
    expect(screen.getByText('超出时长')).toBeInTheDocument();
    expect(screen.getByText(/\+3\.0 秒/)).toBeInTheDocument();
  });

  it('container.killed without ceiling/tolerance still renders age', () => {
    render(
      <EventDetailView
        event={makeEvent('container.killed', { reason: 'manual', ageMs: 30_000, incarnationId: 'inc_42' })}
      />,
    );
    expect(screen.getByText('manual')).toBeInTheDocument();
    expect(screen.queryByText('超出时长')).not.toBeInTheDocument();
  });

  it('container.exited tones non-zero exit codes warn', () => {
    const { container } = render(
      <EventDetailView
        event={makeEvent('container.exited', { code: 137, durationMs: 5000, incarnationId: 'inc_1' })}
      />,
    );
    const codeDd = container.querySelector('dt');
    expect(codeDd).toHaveTextContent('退出码');
    expect(screen.getByText('137')).toHaveClass('text-text-secondary');
  });

  it('container.exited retains optional diagnosis fields and future fields', () => {
    render(
      <EventDetailView
        event={makeEvent('container.exited', {
          code: 137,
          durationMs: 5000,
          incarnationId: 'inc_1',
          signal: null,
          reason: 'unexpected',
          oomSuspected: true,
          producerNote: null,
        })}
      />,
    );
    expect(screen.getByText('unexpected')).toBeInTheDocument();
    expect(screen.getByText('OOM 推测')).toBeInTheDocument();
    expect(screen.getByText('退出信号')).toBeInTheDocument();
    expect(screen.getByText('producerNote')).toBeInTheDocument();
    expect(screen.getAllByText('空值')).toHaveLength(2);
  });

  it('agent.sdk-error renders classification with error tone + raw message', () => {
    render(
      <EventDetailView
        event={makeEvent('agent.sdk-error', {
          classification: 'rate-limit',
          model: 'claude-opus-4-7',
          rawMessage: 'too many requests',
        })}
      />,
    );
    expect(screen.getByText('rate-limit')).toHaveClass('text-danger-text');
    expect(screen.getByText('too many requests')).toBeInTheDocument();
  });

  it('routing.dropped surfaces reason + channel + messaging group', () => {
    render(
      <EventDetailView
        event={makeEvent('routing.dropped', {
          reason: 'no-binding',
          channelType: 'discord',
          messagingGroupId: 'mg_42',
        })}
      />,
    );
    expect(screen.getByText('no-binding')).toBeInTheDocument();
    expect(screen.getByText('discord')).toBeInTheDocument();
    expect(screen.getByText('mg_42')).toBeInTheDocument();
  });

  it('observability.event-write-failed sample row (no aggregate fields) renders original kind + error only', () => {
    render(
      <EventDetailView
        event={makeEvent('observability.event-write-failed', {
          kind: 'observability.event-write-failed',
          originalKind: 'agent.mcp-tool-error',
          error: 'no message blocks',
        })}
      />,
    );
    expect(screen.getByText('原事件类型')).toBeInTheDocument();
    expect(screen.getByText('agent.mcp-tool-error')).toBeInTheDocument();
    expect(screen.getByText('错误')).toBeInTheDocument();
    expect(screen.getByText('no message blocks')).toBeInTheDocument();
    expect(screen.queryByText('聚合')).not.toBeInTheDocument();
    expect(screen.queryByText('次数')).not.toBeInTheDocument();
    expect(screen.queryByText('未映射字段')).not.toBeInTheDocument();
  });

  it('observability.event-write-failed hourly summary row renders 聚合/次数/窗口起止 instead of degrading to 未映射字段', () => {
    render(
      <EventDetailView
        event={makeEvent('observability.event-write-failed', {
          kind: 'observability.event-write-failed',
          originalKind: 'agent.mcp-tool-error',
          error: 'no message blocks',
          aggregated: true,
          count: 37,
          windowStart: '2026-08-03T04:00:00.000Z',
          windowEnd: '2026-08-03T04:58:00.000Z',
        })}
      />,
    );
    expect(screen.getByText('聚合')).toBeInTheDocument();
    expect(screen.getByText('次数')).toBeInTheDocument();
    expect(screen.getByText('37')).toBeInTheDocument();
    expect(screen.getByText('窗口起止')).toBeInTheDocument();
    expect(screen.queryByText('未映射字段')).not.toBeInTheDocument();
  });

  it('falls back to generic flatten for unknown kinds', () => {
    render(
      <EventDetailView event={makeEvent('custom.unknown-kind', { foo: 'bar', count: 42, nested: { inner: true } })} />,
    );
    expect(screen.getByText('foo')).toBeInTheDocument();
    expect(screen.getByText('bar')).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('inner')).toBeInTheDocument();
    expect(screen.getByText('是')).toBeInTheDocument();
    expect(screen.queryByText('{"inner":true}')).not.toBeInTheDocument();
  });

  it('explains Chronicle SQL failures and does not dump argsRedacted as JSON', () => {
    render(
      <EventDetailView
        event={makeEvent('agent.mcp-tool-error', {
          tool: 'chronicle_query',
          exceptionMessage: 'Error: no such column: resolution (CHRONICLE_INTERNAL_ERROR)',
          durationMs: 2,
          argsRedacted: {
            op: 'query-sql',
            argv: [
              'SELECT id, status, resolution, resolution_note FROM clarification_requests WHERE id IN (306,307,308) ORDER BY id',
            ],
          },
        })}
      />,
    );
    expect(screen.getByText(/clarification_requests 表不存在 resolution 字段/)).toBeInTheDocument();
    expect(screen.getByText('CHRONICLE_INTERNAL_ERROR')).toBeInTheDocument();
    expect(screen.getByText(/306、307、308，共 3 条/)).toBeInTheDocument();
    expect(screen.queryByText(/\{"op":"query-sql"/)).not.toBeInTheDocument();
  });

  it('explains nMem Kuzu memory exhaustion and keeps redacted query limits readable', () => {
    const { container } = render(
      <EventDetailView
        event={makeEvent('agent.mcp-tool-error', {
          tool: 'nmem_evolves_query',
          exceptionMessage:
            'Error: nMem 500: {"detail":"kuzu error: Query execution failed: Buffer manager exception: Unable to allocate memory! The buffer pool is full and no memory could be freed!"}',
          stackTop: '',
          durationMs: 2,
          argsRedacted: { query: 'memory candidates', limit: 50 },
        })}
      />,
    );
    expect(screen.getByText('Kuzu 查询内存池已满，当前查询无法再分配内存。')).toBeInTheDocument();
    expect(screen.getByText(/没有取得查询结果/)).toBeInTheDocument();
    expect(screen.getByText(/缩小单次查询范围/)).toBeInTheDocument();
    expect(screen.getByText('50')).toBeInTheDocument();
    expect(container).not.toHaveTextContent('{"detail"');
  });

  it('renders non-Chronicle MCP args and object redaction sentinels semantically', () => {
    render(
      <EventDetailView
        event={makeEvent('agent.mcp-tool-error', {
          tool: 'nowledge_mem',
          exceptionMessage: 'failed',
          stackTop: '',
          durationMs: 2,
          argsRedacted: { _redactError: true },
        })}
      />,
    );
    expect(screen.getByText('参数摘要')).toBeInTheDocument();
    expect(screen.getByText('脱敏过程失败，原始参数未记录')).toBeInTheDocument();
  });

  it('preserves a known field when its producer sends the wrong type', () => {
    render(
      <EventDetailView
        event={makeEvent('agent.mcp-tool-error', {
          tool: 'submit_memory_audit_result',
          exceptionMessage: 'validation failed',
          durationMs: '2ms',
          validationErrors: 'scope is required',
        })}
      />,
    );
    expect(screen.getByText('未映射字段')).toBeInTheDocument();
    expect(screen.getByText('scope is required')).toBeInTheDocument();
    expect(screen.getByText('2ms')).toBeInTheDocument();
  });

  it('renders old/new payloads as explicit field changes', () => {
    const { container } = render(
      <EventDetailView
        event={makeEvent('custom.changed', {
          old: { status: 'asked', tags: ['旧', '保留'] },
          new: { status: 'resolved', tags: ['保留', '新'] },
        })}
      />,
    );
    expect(screen.getByText('字段变化')).toBeInTheDocument();
    expect(container).toHaveTextContent(/从 asked 改为 resolved/);
    expect(container).toHaveTextContent(/删除：旧/);
    expect(container).toHaveTextContent(/新增：新/);
  });

  it('renders old_values/new_values JSON strings as leaf-level changes', () => {
    const { container } = render(
      <EventDetailView
        event={makeEvent('custom.audit-change', {
          old_values: '{"status":"asked","keep":1}',
          new_values: '{"status":"resolved","keep":1}',
        })}
      />,
    );
    expect(container).toHaveTextContent(/status.*从 asked 改为 resolved/);
    expect(container).not.toHaveTextContent(/keep.*从/);
  });

  it('renders nothing when detail is empty and unknown kind', () => {
    const { container } = render(<EventDetailView event={makeEvent('custom.empty', {})} />);
    expect(container.firstChild).toBeNull();
  });

  it('carries data-event-detail-kind on the dl for agent scraping', () => {
    const { container } = render(<EventDetailView event={makeEvent('container.killed', { reason: 'manual' })} />);
    expect(container.querySelector('dl')).toHaveAttribute('data-event-detail-kind', 'container.killed');
  });
});

describe('event detail fact boundaries', () => {
  it.each([
    "SELECT id FROM statements WHERE status IN ('active','draft')",
    'SELECT id FROM statements WHERE id IN (SELECT id FROM related_records)',
    'SELECT id FROM statements WHERE other_id IN (306,307)',
    'SELECT id FROM statements WHERE unknown IN (306,307)',
    "SELECT id FROM statements WHERE id IN ('x,y', 'z') AND status='active'",
  ])('does not invent target record counts for %s', (sql) => {
    render(
      <EventDetailView
        event={makeEvent('agent.mcp-tool-error', {
          tool: 'chronicle_query',
          argsRedacted: { argv: [sql] },
          exceptionMessage: 'raw query error',
        })}
      />,
    );
    expect(screen.queryByText('目标记录')).not.toBeInTheDocument();
    expect(screen.getByText(sql, { selector: 'pre' })).toBeInTheDocument();
  });
  it('handles quoted literal commas as one ID and preserves raw query content', () => {
    const sql = "SELECT id FROM statements WHERE id IN ('x,y','z')";
    render(
      <EventDetailView
        event={makeEvent('agent.mcp-tool-error', {
          tool: 'chronicle_query',
          argsRedacted: { argv: [sql] },
          exceptionMessage: 'raw query error',
        })}
      />,
    );
    expect(screen.getByText(/'x,y'、'z'，共 2 条/)).toBeInTheDocument();
    expect(screen.getByText(sql, { selector: 'pre' })).toBeInTheDocument();
  });
  it('matches null and missing aliases by raw field identity and retains unknown source values', async () => {
    const { container } = render(
      <EventDetailView
        event={makeEvent('container.spawned', { incarnationId: null, image: undefined, argsHead: '', mountCount: 0 })}
      />,
    );
    for (const locale of ['zh-CN', 'en']) {
      await act(() => webI18n.changeLanguage(locale));
      const labels = [...container.querySelectorAll('dt')].map((dt) => dt.textContent);
      expect(labels).toHaveLength(4);
      expect(labels).toEqual(
        locale === 'en'
          ? ['Container incarnation', 'Image', 'Startup arguments', 'Mount count']
          : ['容器实例', '镜像', '启动参数', '挂载数'],
      );
      expect(screen.getByText(locale === 'en' ? 'Null' : '空值')).toBeInTheDocument();
      expect(screen.getByText(locale === 'en' ? 'Not provided' : '未提供')).toBeInTheDocument();
      expect(screen.getByText('0')).toBeInTheDocument();
    }
  });
  it('only translates the declared snapshot-source enum in its real event context', () => {
    const { rerender } = render(
      <EventDetailView
        event={makeEvent('observability.snapshot-parse-error', { source: 'custom-source', error: 'raw error' })}
      />,
    );
    expect(screen.getByText('custom-source')).toBeInTheDocument();
    rerender(
      <EventDetailView
        event={makeEvent('custom.user-event', { source: 'inbound', status: 'never', title: 'default' })}
      />,
    );
    expect(screen.getByText('source')).toBeInTheDocument();
    expect(screen.getByText('inbound')).toBeInTheDocument();
    expect(screen.getByText('status')).toBeInTheDocument();
    expect(screen.getByText('never')).toBeInTheDocument();
    expect(screen.queryByText('传入快照')).not.toBeInTheDocument();
  });
});
