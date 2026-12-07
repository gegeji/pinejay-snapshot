import { useEffect, useState, type ReactNode } from 'react';
import { BackLink } from '../../components/ui/BackLink';
import { TextLink } from '../../components/ui/TextLink';
import { useLocation, useParams } from 'react-router-dom';
import { message } from '../../../../src/shared/i18n/messages';
import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import { useMessage } from '../../i18n';
import {
  ReadShell,
  ReadStatus,
  ReadSection,
  SourceText,
  StatementTable,
  readView,
  sourceUrl,
  useStatementCopy,
  type FragmentView,
  type Statement,
} from './statementRead';
import { formatDateTime } from './fragmentLabels';
import { RelatedIssues, IssueOriginProvider } from './checkShared';
import { dayTime, useDraftCopy } from './draftReview';
import { useLocale } from '../../i18n';
import { cn } from '../../lib/cn';

export default function FragmentDetailPage() {
  const t = useStatementCopy();
  const draftCopy = useDraftCopy();
  const locale = useLocale();
  const { id = '' } = useParams();
  const location = useLocation();
  const query = useChronicleQuery(id ? `/api/chronicle/statement-fragments/${encodeURIComponent(id)}` : null, {
    identityBound: true,
  });
  const data = readView<FragmentView>(query.payload, 'fragment');
  const [selected, setSelected] = useState<number>();
  const [hovered, setHovered] = useState<number>();
  useEffect(() => {
    const match = location.hash.match(/^#statement-(\d+)$/);
    setSelected(match ? Number(match[1]) : undefined);
  }, [id, location.hash]);
  useEffect(() => {
    if (selected && data) document.getElementById(`statement-${selected}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [selected, data]);
  const f = data?.fragment;
  const versions = data?.draft?.versions ?? [];
  const sourceLabel = [
    t('chat'),
    f?.is_self ? t('self') : null,
    f?.is_hearsay ? t('hearsay') : null,
    f?.is_archival ? t('archival') : null,
    f?.is_ai_generated ? t('ai') : null,
  ]
    .filter(Boolean)
    .join(t('listJoin'));
  return (
    <IssueOriginProvider label={f ? `${f.said_at || ''} ${t('fragmentTitle')}`.trim() : null}>
      <ReadShell
        title={`${f?.said_at || ''} ${t('fragmentTitle')}`}
        back={<BackLink to="/m/chronicle/fragments">{t('backFragments')}</BackLink>}
      >
        {data && !query.error ? (
          <>
            <RelatedIssues kind="fragment" id={id} />
            <dl className="flex flex-col gap-[6px] text-[13px] leading-[18px] md:flex-row md:flex-wrap md:gap-x-[40px] md:gap-y-[8px]">
              <FragmentFact label={t('source')}>{sourceLabel}</FragmentFact>
              <FragmentFact label={t('said')}>{f?.said_at || t('unknown')}</FragmentFact>
              <FragmentFact label={t('created')}>{f?.created_at || t('unknown')}</FragmentFact>
              <FragmentFact label={t('compileStatus')}>
                {f?.statement_status === 'extracted' ? (
                  t('compileExtracted')
                ) : f?.statement_status === 'nothing_to_record' ? (
                  <span className="flex flex-wrap gap-x-4">
                    <span>{t('compileNothing')}</span>
                    {f.statement_note ? <span className="text-text-muted">{f.statement_note}</span> : null}
                  </span>
                ) : (
                  t('compilePending')
                )}
              </FragmentFact>
              {versions.length > 1 && data.draft ? (
                <FragmentFact label={draftCopy('versions')}>
                  {draftCopy('versionOf', { version: data.draft.version, total: data.draft.latest_version })}
                </FragmentFact>
              ) : null}
              {f?.source_message_ids && <FragmentFact label={t('sourceMessage')}>{f.source_message_ids}</FragmentFact>}
            </dl>
            <div className="fragment-reading-grid grid min-w-0 gap-x-[32px] gap-y-[20px]">
              <ReadSection title={t('raw')} className="fragment-raw">
                <div className="rounded-[12px] border border-border bg-surface px-[16px] py-[12px]">
                  <SourceText
                    raw={data.fragment.raw_text}
                    statement={data.statements.find((s) => s.id === selected)}
                    hovered={data.statements.find((s) => s.id === hovered)}
                  />
                </div>
                {data.source.documents.map((d) => {
                  const url = sourceUrl(d.url);
                  return url ? (
                    <TextLink key={d.id} intent="external" href={url} className="self-start">
                      {d.title || t('openSource')}
                    </TextLink>
                  ) : (
                    <p key={d.id} className="text-text-muted">
                      {d.title}
                    </p>
                  );
                })}
                {versions.length > 1 ? (
                  <ReadSection title={draftCopy('versions')}>
                    <div className="flex flex-col gap-[2px] rounded-[12px] bg-surface p-1 shadow-[inset_0_0_0_1px_var(--border)]">
                      {versions.map((v) => {
                        const label = draftCopy('versionAt', {
                          version: v.version,
                          time: dayTime(v.committed_at, locale, draftCopy('today')),
                        });
                        const current = v.fragment_id === data.fragment.id;
                        return (
                          <div
                            key={v.version}
                            className={cn(
                              'flex justify-between gap-3 rounded-sm px-3 py-[10px] text-body text-text',
                              current && 'bg-item-current font-semibold',
                            )}
                          >
                            <span>{label}</span>
                            {current ? (
                              <span className="font-normal text-text-muted">{draftCopy('viewing')}</span>
                            ) : (
                              <TextLink intent="plain" to={`/m/chronicle/fragment/${v.fragment_id}`}>
                                {draftCopy('view')}
                              </TextLink>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </ReadSection>
                ) : null}
              </ReadSection>
              <ReadSection title={t('extracted')} className="fragment-statements">
                <StatementTable
                  compact
                  statements={data.statements}
                  selectedId={selected}
                  references={data.references}
                  onSelect={(s) => setSelected(s.id)}
                  onHover={(s) => setHovered(s?.id)}
                />
              </ReadSection>
              <ExtractionLog statements={data.statements} fragment={data.fragment} source={sourceLabel} />
            </div>
          </>
        ) : (
          <ReadStatus query={query} />
        )}
      </ReadShell>
    </IssueOriginProvider>
  );
}

function ExtractionLog({
  statements,
  fragment,
  source,
}: {
  statements: Statement[];
  fragment: FragmentView['fragment'];
  source: string;
}) {
  const t = useStatementCopy();
  const m = useMessage();
  const runs = new Map<string, { at: string; actor: string; n: number }>();
  for (const s of statements) {
    if (!s.created_at) continue;
    const at = formatDateTime(s.created_at);
    const key = `${s.created_by ?? ''}|${at}`;
    const run = runs.get(key) ?? { at, actor: s.created_by ?? t('unknown'), n: 0 };
    run.n += 1;
    runs.set(key, run);
  }
  const retracted = statements.filter((s) => s.retracted_at);
  if (runs.size === 0 && !fragment.created_at) return null;
  return (
    <ReadSection title={t('extractionLog')} className="fragment-log">
      <ul className="flex flex-col rounded-[12px] border border-border bg-surface p-[4px]">
        {fragment.created_at ? (
          <li className="flex items-start gap-[10px] px-[12px] py-[9px]">
            <span aria-hidden className="mt-[5px] size-[8px] shrink-0 rounded-full border-[1.5px] border-idle" />
            <span className="flex min-w-0 grow flex-col gap-[2px]">
              <span className="text-text">{t('ingested')}</span>
              <span className="text-text-muted">{source}</span>
            </span>
            <span className="shrink-0 tabular-nums text-text-muted">{formatDateTime(fragment.created_at)}</span>
          </li>
        ) : null}
        {[...runs.values()].map((r) => (
          <li key={`${r.actor}-${r.at}`} className="flex items-start gap-[10px] px-[12px] py-[9px]">
            <span aria-hidden className="mt-[5px] size-[8px] shrink-0 rounded-full bg-info" />
            <span className="min-w-0 grow text-text">
              {m(message('chronicleStatements.extractionWrote', { actor: r.actor, n: r.n }))}
            </span>
            <span className="shrink-0 tabular-nums text-text-muted">{r.at}</span>
          </li>
        ))}
        {retracted.map((s) => (
          <li key={`retracted-${s.id}`} className="flex items-start gap-[10px] px-[12px] py-[9px]">
            <span aria-hidden className="mt-[5px] size-[8px] shrink-0 rounded-full bg-warning" />
            <span className="flex min-w-0 grow flex-col gap-[2px]">
              <span className="text-text">{s.content}</span>
              {s.retracted_reason ? <span className="text-text-muted">{s.retracted_reason}</span> : null}
            </span>
            <span className="shrink-0 tabular-nums text-text-muted">
              {m(
                message('chronicleStatements.extractionRetracted', {
                  at: formatDateTime(s.retracted_at),
                }),
              )}
            </span>
          </li>
        ))}
      </ul>
    </ReadSection>
  );
}

function FragmentFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-[16px] md:flex-col md:gap-[2px]">
      <dt className="w-[80px] shrink-0 text-[12px] leading-[16px] text-text-muted md:w-auto">{label}</dt>
      <dd className="min-w-0 text-text">{children}</dd>
    </div>
  );
}
