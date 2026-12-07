import { createContext, useContext, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';

import { message } from '../../../../src/shared/i18n/messages';
import { isQueryTable, useChronicleQuery } from '../../hooks/useChronicleQuery';
import { Notice } from '../../components/ui/Notice';
import { textLinkClass } from '../../components/ui/TextLink';
import { useMessage } from '../../i18n';
import type { MessageRenderer } from './auditShared';

export function clarificationHref(requestId: number | string): string {
  return `/m/chronicle/clarifications/${encodeURIComponent(String(requestId))}`;
}

export interface IssueOrigin {
  to: string;
  label: string;
}

const IssueOriginContext = createContext<string | null>(null);

export function IssueOriginProvider({ label, children }: { label: string | null | undefined; children: ReactNode }) {
  return <IssueOriginContext.Provider value={label?.trim() || null}>{children}</IssueOriginContext.Provider>;
}

export function useIssueLinkState(): { issueFrom: IssueOrigin } | undefined {
  const label = useContext(IssueOriginContext);
  const { pathname, search } = useLocation();
  return label ? { issueFrom: { to: `${pathname}${search}`, label } } : undefined;
}

export function issueOriginOf(state: unknown): IssueOrigin | null {
  const from = state && typeof state === 'object' ? (state as { issueFrom?: unknown }).issueFrom : undefined;
  if (!from || typeof from !== 'object') return null;
  const { to, label } = from as Record<string, unknown>;
  if (typeof to !== 'string' || !to.startsWith('/m/chronicle/') || to.startsWith('/m/chronicle/clarifications/'))
    return null;
  if (typeof label !== 'string' || !label.trim()) return null;
  return { to, label: label.trim() };
}

const SOURCES = { 'suspect:rule': 'rule', 'suspect:screen': 'screen', 'suspect:sample': 'sample', 'suspect:entity': 'entity' } as const;
type SuspectKind = keyof typeof SOURCES;

export function checkName(kind: string, m: MessageRenderer): string {
  return kind in SOURCES
    ? m(message(`chronicleChecks.kind.${SOURCES[kind as SuspectKind]}`, {}))
    : m(message('chronicleChecks.kind.retired', {}));
}

const KNOWN_VERDICTS = ['fine', 'fix', 'ask', 'agree', 'disagree'] as const;

export function verdictName(verdict: string, m: MessageRenderer): string {
  return (KNOWN_VERDICTS as readonly string[]).includes(verdict)
    ? m(message(`chronicleChecks.verdict.${verdict as (typeof KNOWN_VERDICTS)[number]}`, {}))
    : verdict;
}

export function relatedRequestsPath(kind: 'entity' | 'event' | 'fragment', id: string): string | null {
  return /^[1-9]\d*$/.test(id) ? `/api/chronicle/clarification-requests?status=active&limit=50&${kind}_id=${id}` : null;
}

export function RelatedIssues({
  kind,
  id,
  requests,
}: {
  kind: 'entity' | 'event' | 'fragment';
  id: string;
  requests?: Array<Record<string, unknown>>;
}) {
  const m = useMessage();
  const query = useChronicleQuery(requests ? null : relatedRequestsPath(kind, id));
  const issueState = useIssueLinkState();
  const rows = requests ?? (isQueryTable(query.payload) ? query.payload.rows : []);
  if (rows.length === 0) return null;
  const total = Number(rows[0]?.total_count);
  const count = Number.isSafeInteger(total) && total >= rows.length ? total : rows.length;
  const first = rows[0]!;
  const to = count === 1 ? clarificationHref(String(first.id)) : `/m/chronicle/clarifications?${kind}_id=${id}`;
  return (
    <Notice tone="warn" data-related-issues>
      <div className="flex items-baseline gap-[10px]">
        <span className="min-w-0 flex-1">
          {count === 1
            ? m(
                message('chronicleChecks.related.summaryWithQuestion', {
                  n: String(count),
                  question: String(first.question),
                }),
              )
            : m(message('chronicleChecks.related.summary', { n: String(count) }))}
        </span>
        <Link
          to={to}
          state={count === 1 ? issueState : undefined}
          className={textLinkClass('row', 'shrink-0 text-link hover:text-link')}
        >
          {m(message('chronicleChecks.related.view', {}))}
        </Link>
      </div>
    </Notice>
  );
}
