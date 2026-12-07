import { Link, Navigate, useParams } from 'react-router-dom';
import { textLinkClass } from '../../components/ui/TextLink';
import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import { ReadShell, ReadStatus, readView, entityHref, occurrenceHref, useStatementCopy } from './statementRead';
import { RelatedIssues, IssueOriginProvider } from './checkShared';
export interface LegacyTarget {
  id: number;
  target_type: string;
  target_id: number | null;
  resolved_target_id: number | null;
  target_date: string | null;
  note: string;
  entity?: { display_name: string; type: string };
}
export function legacyTargetHref(target: LegacyTarget): string | null {
  if (target.target_type === 'day' && target.target_date)
    return `/m/chronicle/day/${encodeURIComponent(target.target_date)}`;
  if (!target.resolved_target_id) return null;
  if (target.target_type === 'occurrence') return occurrenceHref(target.resolved_target_id);
  if (target.target_type === 'entity') return entityHref(target.resolved_target_id);
  return null;
}
export default function LegacyEventPage() {
  const t = useStatementCopy();
  const { id = '' } = useParams();
  const query = useChronicleQuery(id ? `/api/chronicle/legacy-events/${encodeURIComponent(id)}` : null, {
    identityBound: true,
  });
  const data = readView<{ view: 'legacy-event-resolution'; targets: LegacyTarget[] }>(
    query.payload,
    'legacy-event-resolution',
  );
  if (data?.targets.length === 1 && legacyTargetHref(data.targets[0]))
    return <Navigate replace to={legacyTargetHref(data.targets[0])!} />;
  return (
    <IssueOriginProvider label={t('legacy')}>
      <ReadShell title={t('legacy')}>
        <RelatedIssues kind="event" id={id} />
        {data && !query.error ? (
          data.targets.map((target) => {
            const href = legacyTargetHref(target);
            return (
              <article key={target.id} className="border-b border-border py-3">
                {href ? (
                  <Link to={href} className={textLinkClass('inline')}>
                    {target.entity?.display_name || target.target_date || `#${target.resolved_target_id}`}
                  </Link>
                ) : (
                  <span>{t('legacyNone')}</span>
                )}
                <p className="mt-1 text-text-secondary">{target.note}</p>
              </article>
            );
          })
        ) : (
          <ReadStatus query={query} />
        )}
      </ReadShell>
    </IssueOriginProvider>
  );
}
