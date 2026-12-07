import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { FigureRecords, FigureTables, FigureTimeline, parseFigureSpec } from './HandbookFigures';

const TABLES = `caption: 每个会话有两个库，各由一方写。
source: src/shared/db/schema.ts
groups:
  - name: inbound.db
    note: Host 写，容器只读
    writer: host
    tables:
      - name: delivered
        note: 每条回复的投递结果
        fields:
          - [message_out_id, → messages_out.id]
          - [status, delivered retrying cancelled]
          - [review_id, 评审记录，→ reviews.id]
  - name: outbound.db
    writer: container
    tables:
      - name: messages_out
        fields:
          - [id, 容器生成]
`;

describe('parseFigureSpec', () => {
  it('reads caption and source and keeps the rest as the body', () => {
    const spec = parseFigureSpec(TABLES);
    expect(spec.caption).toBe('每个会话有两个库，各由一方写。');
    expect(spec.source).toBe('src/shared/db/schema.ts');
    expect(Array.isArray(spec.body.groups)).toBe(true);
  });

  it('rejects a fence that is not a mapping', () => {
    expect(() => parseFigureSpec('- a\n- b')).toThrow();
  });
});

describe('handbook figures', () => {
  it('draws table cards with writer colours, reference fields and a legend', () => {
    const { container } = render(<FigureTables spec={parseFigureSpec(TABLES)} number="1-2" />);
    expect(screen.getAllByText('图 1-2')).toHaveLength(2);
    expect(screen.getByText('结构')).toBeTruthy();
    expect(screen.getByText('delivered')).toBeTruthy();
    expect(container.querySelector('[data-field-reference="messages_out.id"]')?.textContent).toBe(
      '指向 messages_out.id',
    );
    expect(screen.getByText('messages_out.id').classList.contains('font-mono')).toBe(true);
    expect(container.querySelector('svg')).toBeNull();
    expect(container.textContent).not.toContain('→');
    expect(container.querySelector('[data-hb="hb1"]')).not.toBeNull();
    expect(container.querySelector('[data-hb="hb3"]')).not.toBeNull();
    expect(screen.getByText('Host 写')).toBeTruthy();
    expect(screen.getByText('容器写')).toBeTruthy();
    expect(screen.getByText('src/shared/db/schema.ts')).toBeTruthy();
    expect(container.querySelector('[data-field-reference="reviews.id"]')?.textContent).toBe(
      '评审记录，指向 reviews.id',
    );
  });

  it('numbers captured records and shows where they were captured', () => {
    const spec = parseFigureSpec(`caption: 一问一答留下四行。
captured: 生产服务器 qa2_agent 会话的一次问答
records:
  - {time: "13:27:41", label: 平台收到消息, table: messages_in, seq: 1158, db: inbound.db, writer: host, fields: [[id, "-100:1:qa2"]]}
  - {time: "13:27:45", label: 平台接受回复, table: delivered, db: inbound.db, writer: host, fields: [[status, delivered]]}
`);
    render(<FigureRecords spec={spec} number="1-3" />);
    expect(screen.getByText('messages_in（seq 1158）')).toBeTruthy();
    expect(screen.getByText('-100:1:qa2')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getByText('生产服务器 qa2_agent 会话的一次问答')).toBeTruthy();
  });

  it('lays out timeline groups with totals and the end state', () => {
    const spec = parseFigureSpec(`caption: 每次失败后等多久再发。
groups:
  - label: 固定间隔
    total: 到第 6 次累计约 53 分钟
    cells: [[1, 10 秒], [2, 30 秒]]
  - label: 封顶 24 小时
    cells: [[11 至 50, 每次 24 时]]
end: 取消
`);
    const { container } = render(<FigureTimeline spec={spec} number="1-4" />);
    expect(screen.getByText('固定间隔')).toBeTruthy();
    expect(screen.getByText('10 秒')).toBeTruthy();
    expect(screen.getByText('到第 6 次累计约 53 分钟')).toBeTruthy();
    expect(screen.getByText('取消').getAttribute('data-hb')).toBe('hberror');
    expect(container.querySelector('figure')?.getAttribute('data-figure-kind')).toBe('timeline');
  });
});
