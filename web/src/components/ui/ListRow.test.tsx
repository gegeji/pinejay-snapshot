import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ListGroup, ListRow, Pagination, Table, TableCell, TableHead, TableRow } from './ListRow';
import { StatusDot } from './StatusDot';

describe('ListRow', () => {
  it('draws title, second line and a fixed status column', () => {
    const { container } = render(
      <ListGroup>
        <ListRow
          title="QA book DDIV 2"
          meta="Telegram，3 分钟前"
          status={<StatusDot tone="positive">运行中</StatusDot>}
        />
      </ListGroup>,
    );
    expect(container.firstChild).toHaveClass('rounded-md', 'border', 'p-[4px]', 'gap-[2px]');
    expect(screen.getByText('QA book DDIV 2')).toHaveClass('font-medium');
    expect(screen.getByText('运行中').closest('span.w-\\[92px\\]')).not.toBeNull();
  });

  it('selects with the strong current ground and a heavier title, with no divider', () => {
    render(<ListRow title="周报整理" meta="Web，2 小时前" selected onClick={() => undefined} />);
    const row = screen.getByRole('button');
    expect(row).toHaveClass('bg-item-current', 'rounded-sm', 'px-[12px]');
    expect(row).toHaveAttribute('aria-current', 'true');
    expect(row.className).not.toMatch(/border/);
    expect(screen.getByText('周报整理')).toHaveClass('font-semibold');
    expect(screen.getByText('Web，2 小时前')).toHaveClass('text-text-secondary');
  });

  it('hovers on the hover ground and fires onClick', () => {
    const onClick = vi.fn();
    render(<ListRow title="天气晨报" onClick={onClick} />);
    const row = screen.getByRole('button');
    expect(row).toHaveClass('hover:bg-hover');
    fireEvent.click(row);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('is a plain row without onClick', () => {
    render(<ListRow title="只读行" />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('Table', () => {
  it('draws a head without ground and rows with fixed, flexible and numeric cells', () => {
    render(
      <Table>
        <TableHead>
          <TableCell head width={112}>
            编号
          </TableCell>
          <TableCell head>标题</TableCell>
          <TableCell head width={96} align="right">
            tokens
          </TableCell>
        </TableHead>
        <TableRow>
          <TableCell width={112} kind="id">
            DEV-00000020
          </TableCell>
          <TableCell>Web 面板统一设计系统</TableCell>
          <TableCell width={96} align="right" kind="number">
            412,880
          </TableCell>
        </TableRow>
      </Table>,
    );
    expect(screen.getByRole('table')).toHaveClass('rounded-md', 'border');
    expect(screen.getByText('DEV-00000020')).toHaveClass('text-mono');
    expect(screen.getByText('412,880')).toHaveClass('tabular-nums', 'text-right');
    expect(screen.getByText('412,880')).not.toHaveClass('text-mono');
    expect(screen.getByText('编号')).toHaveStyle({ width: '112px' });
    expect(screen.getByText('标题').parentElement).toHaveClass('text-text-muted');
  });

  it('highlights a clickable row on hover and a selected row with the current fill', () => {
    render(
      <Table>
        <TableRow onClick={() => undefined}>
          <TableCell>甲</TableCell>
        </TableRow>
        <TableRow selected>
          <TableCell>乙</TableCell>
        </TableRow>
      </Table>,
    );
    expect(screen.getByText('甲').parentElement).toHaveClass('hover:bg-hover');
    expect(screen.getByText('乙').parentElement).toHaveClass('bg-item-current');
  });
});

describe('Pagination', () => {
  const props = { previousLabel: '上一页', nextLabel: '下一页', pageLabel: (n: number) => `第 ${n} 页` };

  it('marks the current page and changes pages', () => {
    const onPageChange = vi.fn();
    render(
      <Pagination page={2} pageCount={16} onPageChange={onPageChange} summary="第 21 至 40 条，共 312 条" {...props} />,
    );
    expect(screen.getByText('第 21 至 40 条，共 312 条')).toBeInTheDocument();
    const current = screen.getByRole('button', { name: '第 2 页' });
    expect(current).toHaveAttribute('aria-current', 'page');
    expect(current).toHaveClass('bg-nav-current', 'text-accent-text', 'h-[28px]');
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(onPageChange).toHaveBeenCalledWith(3);
    fireEvent.click(screen.getByRole('button', { name: '第 16 页' }));
    expect(onPageChange).toHaveBeenCalledWith(16);
  });

  it('folds a long range with an ellipsis and disables the ends', () => {
    render(<Pagination page={1} pageCount={16} onPageChange={() => undefined} {...props} />);
    expect(document.querySelector('[data-page-gap]')).not.toBeNull();
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '下一页' })).not.toBeDisabled();
  });

  it('lists every page of a short range', () => {
    render(<Pagination page={3} pageCount={5} onPageChange={() => undefined} {...props} />);
    expect(screen.getAllByRole('button')).toHaveLength(7);
    expect(document.querySelector('[data-page-gap]')).toBeNull();
  });
});
