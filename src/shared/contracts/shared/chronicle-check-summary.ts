export type StatementCheckSummary = 'asking' | 'issue' | 'unproven' | 'verifiedInferred' | 'verified' | 'unchecked';

export const CHECKED_STATEMENT_SUMMARIES = ['asking', 'issue', 'unproven', 'verifiedInferred', 'verified'] as const;

const ISSUE = ['unsupported', 'wrong_holder', 'wrong_time', 'issue', 'flagged', 'requested', 'disagree'];
const UNDECIDED = ['unclear', 'undetermined'];
const SETTLED_FINE = ['upheld', 'reverted', 'superseded', 'fixed'];

export function summarizeStatementChecks(
  records: ReadonlyArray<{ verdict: string; caseState: string | null }>,
): StatementCheckSummary {
  if (records.length === 0) return 'unchecked';
  if (records.some((r) => r.caseState === 'with_user')) return 'asking';
  const open = (r: { caseState: string | null }) => !SETTLED_FINE.includes(r.caseState ?? '');
  if (records.some((r) => ISSUE.includes(r.verdict) && open(r) && r.caseState !== 'shelved')) return 'issue';
  if (records.some((r) => (UNDECIDED.includes(r.verdict) || r.caseState === 'shelved') && open(r))) return 'unproven';
  if (records.some((r) => r.verdict === 'holds_inferred')) return 'verifiedInferred';
  return 'verified';
}
