import { cn } from '../../lib/cn';
import { remainingDaysLabel } from '../../lib/format';
import { useLegacyMessage, useMessage } from '../../i18n';
import { message } from '../../../../src/shared/i18n/messages';
import { useRuntimeFormat } from '../../hooks/useRuntimeFormat';
import { StatusDot, type StatusTone } from '../ui/StatusDot';
import type { IssueGroupView } from '../../types-events';

export const ISSUE_COLUMNS = {
  status: 'w-[96px] shrink-0 max-md:order-last max-md:w-[64px]',
  sessions: 'w-[96px] shrink-0 max-md:hidden',
  count: 'w-[64px] shrink-0 text-right tabular-nums max-md:hidden',
  last: 'w-[96px] shrink-0 text-right max-md:hidden',
} as const;

function stateWords(issue: IssueGroupView, m: ReturnType<typeof useMessage>): { tone: StatusTone; text: string } {
  if (issue.state === 'silenced') return { tone: 'idle', text: m({ key: 'state.silenced', params: {} }) };
  const strong = issue.peakSeverity === 'critical' || issue.peakSeverity === 'error';
  return strong
    ? { tone: 'danger', text: m({ key: 'severity.error', params: {} }) }
    : { tone: 'warning', text: m({ key: 'severity.warning', params: {} }) };
}

export function IssueRow({
  issue,
  entityLabel,
  selected,
  onSelect,
}: {
  issue: IssueGroupView;
  entityLabel: string;
  selected: boolean;
  onSelect: (issueKey: string) => void;
}) {
  const m = useMessage();
  const legacy = useLegacyMessage();
  const format = useRuntimeFormat();
  const state = stateWords(issue, m);
  const last = format.relative(issue.lastSeenAt);
  const join = m(message('usage.listJoin', {}));
  const folded = [entityLabel, m({ key: 'detail.count', params: { n: issue.occurrenceCount } }), last]
    .filter(Boolean)
    .join(join);
  return (
    <div
      role="row"
      data-issue-id={issue.issueKey}
      data-issue-state={issue.state}
      data-severity={issue.peakSeverity}
      data-first-seen={issue.firstSeenAt}
      data-last-seen={issue.lastSeenAt}
      data-occurrence-count={issue.occurrenceCount}
      data-silenced-until={issue.state === 'silenced' ? (issue.silencedUntil ?? undefined) : undefined}
      aria-selected={selected || undefined}
      onClick={() => onSelect(issue.issueKey)}
      className={cn(
        'flex cursor-pointer items-center gap-[12px] rounded-sm px-[12px] py-[9px] text-row md:gap-[16px] md:py-[10px]',
        selected ? 'bg-accent-soft' : 'hover:bg-hover',
      )}
    >
      <div role="cell" className={ISSUE_COLUMNS.status}>
        <StatusDot tone={state.tone}>{state.text}</StatusDot>
      </div>
      <div role="cell" className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onSelect(issue.issueKey);
            }}
            className="rounded-xs text-left font-medium text-text outline-none hover:text-link focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            {legacy(issue.titleMessage, issue.title)}
          </button>
          {issue.state === 'silenced' && issue.silencedUntil ? (
            <span className="ml-[16px] text-text-muted">
              {m({
                key: 'groups.detail.issueSilencedRemaining',
                params: { remaining: remainingDaysLabel(issue.silencedUntil, Date.now(), m) },
              })}
            </span>
          ) : null}
        </span>
        <span className="truncate text-meta text-text-muted md:hidden">{folded}</span>
      </div>
      <div role="cell" className={cn(ISSUE_COLUMNS.sessions, 'text-text-secondary')}>
        {entityLabel}
      </div>
      <div role="cell" className={ISSUE_COLUMNS.count}>
        {format.number(issue.occurrenceCount)}
      </div>
      <div role="cell" className={cn(ISSUE_COLUMNS.last, 'text-text-muted')} title={format.absolute(issue.lastSeenAt)}>
        {last}
      </div>
    </div>
  );
}
