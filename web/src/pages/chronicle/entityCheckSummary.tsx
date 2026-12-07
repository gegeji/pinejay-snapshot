import { message } from '../../../../src/shared/i18n/messages';
import { Dot } from '../../components/ui/StatusDot';
import { parseBoardFinding } from '../../hooks/useCheckFindingBoard';
import type { MessageRenderer } from './auditShared';
import { handlingOf, type Handling } from './checkCases';

export type StatementCheckSummary = 'asking' | 'handling' | 'unproven' | 'verified';

export interface EntityCheckRecord {
  statementId: number;
  kind: string;
  handling: Handling;
  checkedAt: string;
  requestId: number | null;
  note: string | null;
}

export function parseEntityCheckRecords(rows: Array<Record<string, unknown>> | null | undefined): EntityCheckRecord[] {
  return (rows ?? []).flatMap((row) => {
    const f = parseBoardFinding(row);
    const first = Number(f.statementId);
    const ids = f.detail?.statements.length ? f.detail.statements : Number.isSafeInteger(first) ? [first] : [];
    const note = f.note?.trim() ? f.note : null;
    return ids.map((statementId) => ({
      statementId,
      kind: f.kind ?? '',
      handling: handlingOf(f),
      checkedAt: f.checkedAt ?? '',
      requestId: f.requestId,
      note,
    }));
  });
}

export function summarize(records: EntityCheckRecord[]): StatementCheckSummary | null {
  const has = (...h: Handling[]) => records.some((r) => h.includes(r.handling));
  if (has('with_user')) return 'asking';
  if (has('system')) return 'handling';
  if (has('shelved')) return 'unproven';
  if (has('fixed', 'upheld', 'reverted')) return 'verified';
  return null;
}

const MARK: Record<StatementCheckSummary, { hollow: boolean; tone: string }> = {
  asking: { hollow: false, tone: 'text-warning' },
  handling: { hollow: true, tone: 'text-warning' },
  unproven: { hollow: true, tone: 'text-text-muted' },
  verified: { hollow: false, tone: 'text-positive' },
};

export function SummaryWord({ summary, m }: { summary: StatementCheckSummary | null; m: MessageRenderer }) {
  if (summary === null) return null;
  const g = MARK[summary];
  return (
    <span data-check-summary={summary} className="text-text">
      <Dot hollow={g.hollow} className={`mr-[6px] align-middle ${g.tone}`} />
      {m(message(`checksHome.entity.${summary}`, {}))}
    </span>
  );
}
