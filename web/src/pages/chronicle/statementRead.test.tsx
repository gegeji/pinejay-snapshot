import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { StatementTable, SourceText, sourceParts, sourceSegments, sourceUrl, type Statement } from './statementRead';
import { legacyTargetHref } from './LegacyEventPage';
import { changeStatementFilter, statementListParams } from './StatementsPage';
import { checkLink } from '../../lib/url-contract';
const s: Statement = {
  id: 4,
  fragment_id: 9,
  subject_id: 2,
  subject: '你',
  kind: 'view',
  content: '老师的判断乐观',
  said_at: '2026-08-12',
  rank: 'deprecated',
  holder_id: 3,
  holder: '老师',
  excerpt: '老师说七成把握',
  occurrence_id: 12,
  occurrence_title: '模拟卷评估',
  valid_from: '2026-08',
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
describe('statement reading', () => {
  it('preserves UTF-16 positions including surrogate pairs', () =>
    expect(sourceParts('你😀今天考试', { ...s, span: { start: 1, end: 3 } })).toEqual(['你', '😀', '今天考试']));
  it.each([
    { start: null, end: null },
    { start: 2, end: 2 },
    { start: -1, end: 2 },
    { start: 0, end: 99 },
  ])('does not fabricate an invalid range %s', (span) =>
    expect(sourceParts('原文', { ...s, span })).toEqual(['原文', '', '']),
  );
  it('renders full source and marks only the selected extraction', () => {
    render(<SourceText raw="你😀今天考试" statement={{ ...s, span: { start: 1, end: 3 } }} />);
    expect(document.querySelector('mark')?.textContent).toBe('😀');
    expect(document.querySelector('p')?.textContent).toBe('你😀今天考试');
  });
  it('selects a compact row from anywhere but its links', () => {
    const onSelect = vi.fn();
    render(
      <MemoryRouter>
        <StatementTable compact statements={[s]} onSelect={onSelect} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('link', { name: '老师' }));
    fireEvent.click(screen.getByRole('link', { name: '模拟卷评估' }));
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('老师说七成把握'));
    expect(onSelect).toHaveBeenCalledWith(s);
  });
  it('marks hovered and selected spans apart, the hovered one winning where they overlap', () => {
    expect(
      sourceSegments('你😀今天考试', { ...s, span: { start: 1, end: 5 } }, { ...s, span: { start: 3, end: 7 } }),
    ).toEqual([{ text: '你' }, { text: '😀', mark: 'selected' }, { text: '今天考试', mark: 'hovered' }]);
    expect(sourceSegments('原文', { ...s, span: { start: 0, end: 9 } }, null)).toEqual([{ text: '原文' }]);
    render(
      <SourceText
        raw="你😀今天考试"
        statement={{ ...s, span: { start: 1, end: 3 } }}
        hovered={{ ...s, span: { start: 3, end: 5 } }}
      />,
    );
    expect(document.querySelector('mark[data-mark="selected"]')?.textContent).toBe('😀');
    expect(document.querySelector('mark[data-mark="hovered"]')?.textContent).toBe('今天');
    expect(document.querySelector('p')?.textContent).toBe('你😀今天考试');
  });
  it('expands source inline with holder, dates, status and occurrence preserved', () => {
    render(
      <MemoryRouter>
        <StatementTable statements={[s]} />
      </MemoryRouter>,
    );
    expect(screen.getByText('已被更正')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '老师' })).toHaveAttribute('href', '/m/chronicle/entity/3');
    fireEvent.click(screen.getByRole('button', { name: '展开' }));
    expect(screen.getByText(s.excerpt!)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '片段' })).toHaveAttribute('href', '/m/chronicle/fragment/9#statement-4');
    expect(screen.getByRole('link', { name: '模拟卷评估' })).toHaveAttribute('href', '/m/chronicle/occurrence/12');
  });
  it('writes the holder as quiet grey text that still links, and the expand toggle as plain text without an icon', () => {
    render(
      <MemoryRouter>
        <StatementTable statements={[s]} />
      </MemoryRouter>,
    );
    const holder = screen.getByRole('link', { name: '老师' });
    expect(holder).toHaveClass('text-text-muted', 'hover:underline');
    expect(holder).not.toHaveClass('underline');
    const toggle = screen.getByRole('button', { name: '展开' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveClass('text-accent-text');
    expect(toggle.querySelector('svg')).toBeNull();
  });
  it('leaves the state out of the narrow meta line for a plain statement', () => {
    const { container } = render(
      <MemoryRouter>
        <StatementTable statements={[{ ...s, rank: 'normal' }]} />
      </MemoryRouter>,
    );
    expect(container.querySelector('.statement-state-quiet')).not.toBeNull();
  });
  it('keeps withdrawn history and bidirectional correction source anchors', () => {
    render(
      <MemoryRouter>
        <StatementTable
          statements={[{ ...s, retracted_at: '2026-09-01' }]}
          references={[
            {
              id: 1,
              kind: 'corrects',
              from_id: 8,
              to_id: 4,
              from_href: '/m/chronicle/fragment/10#statement-8',
              to_href: '/m/chronicle/fragment/9#statement-4',
              from_content: '改正',
              to_content: s.content,
              from_said_at: '2026-08-13',
              to_said_at: s.said_at,
            },
          ]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('已撤回')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '更正 2026-08-13' })).toHaveAttribute(
      'href',
      '/m/chronicle/fragment/10#statement-8',
    );
  });
  it('resets offset when filters change while retaining other filters', () => {
    const p = changeStatementFilter(new URLSearchParams('kind=view&offset=100&holder_id=3'), 'rank', 'deprecated');
    expect(p.get('offset')).toBeNull();
    expect(p.get('holder_id')).toBe('3');
    expect(statementListParams(p).get('limit')).toBe('50');
  });
  it('does not forward arbitrary URL flags to the list API', () =>
    expect(statementListParams(new URLSearchParams('sql=drop&retracted=true')).toString()).toBe(
      'limit=50&retracted=true',
    ));
  it('uses mapped live IDs and distinct destinations, never the old event ID', () => {
    const target = {
      id: 1,
      target_type: 'occurrence',
      target_id: 88,
      resolved_target_id: 99,
      target_date: null,
      note: '',
    };
    expect(legacyTargetHref(target)).toBe('/m/chronicle/occurrence/99');
    expect(legacyTargetHref({ ...target, target_type: 'entity' })).toBe('/m/chronicle/entity/99');
    expect(legacyTargetHref({ ...target, target_type: 'none' })).toBeNull();
    expect(legacyTargetHref({ ...target, target_type: 'day', target_date: '2026-09-01' })).toBe(
      '/m/chronicle/day/2026-09-01',
    );
  });
  it('only opens real HTTP source URLs', () => {
    expect(sourceUrl(null)).toBeNull();
    expect(sourceUrl('javascript:alert(1)')).toBeNull();
    expect(sourceUrl('message-123')).toBeNull();
    expect(sourceUrl('https://example.org/source')).toBe('https://example.org/source');
  });
  it('declares all reading links and consumed filters', () => {
    for (const href of [
      '/m/chronicle/statements?kind=view&holder_id=3&offset=50',
      '/m/chronicle/day/2026-09-01',
      '/m/chronicle/entity/9?as_of=2026-09-01',
      '/m/chronicle/timeline?from=2025&to=2026&entity_id=3',
    ])
      expect(checkLink(href)).toEqual({ unresolved: false, undeclared: [] });
  });
});
