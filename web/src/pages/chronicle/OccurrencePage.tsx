import { useParams, useSearchParams } from 'react-router-dom';
import { BackLink } from '../../components/ui/BackLink';
import { TextLink } from '../../components/ui/TextLink';
import { useState } from 'react';
import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import {
  ReadShell,
  ReadStatus,
  ReadSection,
  StatementTable,
  entityHref,
  occurrenceHref,
  fragmentHref,
  readView,
  useStatementCopy,
  useStatementPhrase,
  type Statement,
} from './statementRead';
import { RelatedIssues, IssueOriginProvider } from './checkShared';
import { OccurrenceParts, type OccurrencePart } from './OccurrenceParts';
import { WikiTopics } from './WikiTopics';
export interface OccurrenceView {
  view: 'occurrence';
  occurrence: { id: number; title: string; date: string | null };
  time: { from: string; to: string } | null;
  place: Statement | null;
  fulfills: Statement | null;
  people: Array<{ id: number; name: string }>;
  parent: { id: number; title: string } | null;
  parts: OccurrencePart[];
  tellings: Array<{ said_at: string; statements: Statement[] }>;
  links: Array<{ from_id: number; to_id: number; kind: string }>;
}
export default function OccurrencePage() {
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const { id = '' } = useParams();
  const [params] = useSearchParams();
  const asOf = params.get('as_of');
  const slice = asOf ? `?${new URLSearchParams({ as_of: asOf })}` : '';
  const backParams = new URLSearchParams();
  for (const key of ['from', 'to', 'entity_id', 'as_of']) {
    if (params.get(key)) backParams.set(key, params.get(key)!);
  }
  const query = useChronicleQuery(id ? `/api/chronicle/occurrences/${encodeURIComponent(id)}${slice}` : null, {
    identityBound: true,
  });
  const data = readView<OccurrenceView>(query.payload, 'occurrence');
  const [showCorrected, setShowCorrected] = useState(true);
  const statements =
    data?.tellings
      .flatMap((telling) => telling.statements)
      .sort((a, b) => a.said_at.localeCompare(b.said_at) || a.id - b.id) || [];
  const references = (data?.links || []).flatMap((link, i) => {
    const from = statements.find((s) => s.id === link.from_id);
    const to = statements.find((s) => s.id === link.to_id);
    return from && to
      ? [
          {
            ...link,
            id: i,
            from_href: fragmentHref(from.fragment_id, from.id),
            to_href: fragmentHref(to.fragment_id, to.id),
            from_content: from.content,
            to_content: to.content,
            from_said_at: from.said_at,
            to_said_at: to.said_at,
          },
        ]
      : [];
  });
  return (
    <IssueOriginProvider label={data?.occurrence.title}>
      <ReadShell
        title={data?.occurrence.title || t('occurrence')}
        back={
          <BackLink to={`/m/chronicle/timeline${backParams.size ? `?${backParams}` : ''}`}>
            {t('backTimeline')}
          </BackLink>
        }
      >
        {data && !query.error ? (
          <>
            <RelatedIssues kind="entity" id={id} />
            <dl className="flex flex-wrap gap-x-[32px] gap-y-[12px]">
              <div>
                <dt className="text-[12px] text-text-muted">{t('valid')}</dt>
                <dd>
                  {data.time
                    ? [data.time.from, data.time.to].filter((x, i, a) => a.indexOf(x) === i).join(t('rangeJoin'))
                    : data.occurrence.date || t('unknown')}
                </dd>
              </div>
              <div>
                <dt className="text-[12px] text-text-muted">{t('place')}</dt>
                <dd>
                  {data.place?.object_id ? (
                    <TextLink intent="inline" to={`${entityHref(data.place.object_id)}${slice}`}>
                      {data.place.object}
                    </TextLink>
                  ) : (
                    data.place?.value || t('unknown')
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-[12px] text-text-muted">{t('people')}</dt>
                <dd className="flex flex-wrap gap-3">
                  {data.people.map((p) => (
                    <TextLink key={p.id} intent="inline" to={`${entityHref(p.id)}${slice}`}>
                      {p.name}
                    </TextLink>
                  ))}
                </dd>
              </div>
              <div>
                <dt className="text-[12px] text-text-muted">{t('records')}</dt>
                <dd>
                  {phrase.count(statements.length)}
                  {t('listJoin')}
                  {phrase.fragments(new Set(statements.map((s) => s.fragment_id)).size)}
                </dd>
              </div>
            </dl>
            <WikiTopics id={id} />
            {data.parent && (
              <ReadSection title={t('parent')}>
                <TextLink
                  intent="go"
                  className="self-start"
                  to={`${occurrenceHref(data.parent.id)}${backParams.size ? `?${backParams}` : ''}`}
                >
                  {data.parent.title}
                </TextLink>
              </ReadSection>
            )}
            {data.parts.length > 0 && (
              <ReadSection title={t('parts')} aside={phrase.occurrenceTally(data.parts.length)}>
                <OccurrenceParts parts={data.parts} context={backParams.toString()} />
              </ReadSection>
            )}
            <ReadSection title={t('relatedStatements')}>
              <div className="flex flex-wrap items-center justify-between gap-3 text-[12px] text-text-secondary">
                <span>{t('oldestFirst')}</span>
                <label className="flex items-center gap-2 text-[13px] text-text">
                  <input
                    type="checkbox"
                    className="accent-accent"
                    checked={showCorrected}
                    onChange={(e) => setShowCorrected(e.target.checked)}
                  />
                  {t('showCorrected')}
                </label>
              </div>
              <StatementTable
                statements={showCorrected ? statements : statements.filter((s) => s.rank !== 'deprecated')}
                references={references}
              />
            </ReadSection>
          </>
        ) : (
          <ReadStatus query={query} />
        )}
      </ReadShell>
    </IssueOriginProvider>
  );
}
