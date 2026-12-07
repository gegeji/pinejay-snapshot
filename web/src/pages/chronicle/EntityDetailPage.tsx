import { BackLink } from '../../components/ui/BackLink';
import { Fragment, useState, type ReactNode } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { TextLink } from '../../components/ui/TextLink';
import { Pill } from '../../components/ui/Pill';
import { isMultiSection, isQueryTable, useChronicleQuery } from '../../hooks/useChronicleQuery';
import { useLocale } from '../../i18n';
import { cn } from '../../lib/cn';
import { formatCount } from './auditShared';
import { EntityChecks, EntityOccurrences, EntityQuestions } from './entityChecksPanel';
import { WikiTopics } from './WikiTopics';
import { entityFields, type EntityField } from './entityFields';
import { RelatedIssues, relatedRequestsPath, IssueOriginProvider } from './checkShared';
import { EntityPeriods } from './entityPeriods';
import { EntitySummary, type EntitySummaryData } from './EntitySummary';
import {
  ProfileTable,
  SectionTitle,
  StatementTabs,
  STATEMENT_SECTIONS,
  type ProfileAttribute,
  type StatementSection,
} from './entityProfileTables';
import {
  NamedEntity,
  ReadStatus,
  readView,
  useEntityTypeLabel,
  useStatementCopy,
  useStatementPhrase,
  type Statement,
} from './statementRead';
import './statementRead.css';

interface ProfileView {
  view: 'profile';
  entity: {
    id: number;
    display_name: string;
    type: string;
    first_said_at?: string | null;
    last_said_at?: string | null;
  };
  names: Array<{ name: string; perspective_id: number | null; perspective: string | null }>;
  statement_count?: number;
  gender: { value: string; source: string } | null;
  attributes: ProfileAttribute[];
  incoming?: ProfileAttribute[];
  facts: Statement[];
  happened: Statement[];
  views: Statement[];
  plans: Statement[];
  mentioned_in?: Statement[];
  occurrences: Array<{ id: number; title: string; date: string | null; statements?: number }>;
  counts?: Partial<Record<StatementSection | 'occurrences', number>>;
  kinship: { term: string | null; path: Array<{ entity_id: number; name: string; step: string }> } | null;
  summary?: EntitySummaryData | null;
}

const CHECK_ROWS = 200;

export default function EntityDetailPage() {
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const locale = useLocale();
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const asOf = params.get('as_of') || '';
  const query = useChronicleQuery(
    id
      ? `/api/chronicle/profiles/${encodeURIComponent(id)}?${new URLSearchParams([
          ...(asOf ? [['as_of', asOf]] : []),
          ['lang', locale],
        ])}`
      : null,
    { identityBound: true },
  );
  const data = readView<ProfileView>(query.payload, 'profile');
  const requestsQuery = useChronicleQuery(asOf ? null : relatedRequestsPath('entity', id ?? ''), {
    identityBound: true,
  });
  const requests = isQueryTable(requestsQuery.payload) ? requestsQuery.payload.rows : [];
  const checksQuery = useChronicleQuery(
    id && !asOf ? `/api/chronicle/checks/entities/${encodeURIComponent(id)}?limit=${CHECK_ROWS}&offset=0` : null,
    { identityBound: true },
  );
  const checkRecords = asOf
    ? null
    : checksQuery.error
      ? null
      : isMultiSection(checksQuery.payload)
        ? (checksQuery.payload.sections.find((s) => s.heading === 'Findings')?.table.rows ?? [])
        : undefined;
  const relations =
    data?.attributes.filter((a) => [...a.current, ...a.history].some((s) => s.object_id && a.key !== 'addressed_as')) ||
    [];
  const attributes = data?.attributes.filter((a) => !relations.includes(a)) || [];
  const incoming = (data?.incoming ?? []).map((a) => ({ ...a, incoming: true }));
  const counts: Record<StatementSection, number> = {
    fact: data?.counts?.fact ?? data?.facts.length ?? 0,
    happened: data?.counts?.happened ?? data?.happened.length ?? 0,
    view: data?.counts?.view ?? data?.views.length ?? 0,
    plan: data?.counts?.plan ?? data?.plans.length ?? 0,
    mentioned_in: data?.counts?.mentioned_in ?? data?.mentioned_in?.length ?? 0,
  };
  const n = (v: number) => formatCount(v, locale);
  const setAsOf = (value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set('as_of', value);
    else next.delete('as_of');
    setParams(next);
  };
  const typeName = useEntityTypeLabel();
  const typeLabel = data ? typeName(data.entity.type) : null;
  return (
    <IssueOriginProvider label={data?.entity.display_name}>
      <PageScaffold className="chronicle-statement-read">
        <PageHeader
          eyebrow={<BackLink to="/m/chronicle/entities">{t('backEntities')}</BackLink>}
          title={data?.entity.display_name || t('profile')}
          count={typeLabel ? <Pill className="rounded-pill">{typeLabel}</Pill> : undefined}
          note={
            data && !query.error && data.statement_count != null && data.statement_count > 0 ? (
              <TextLink
                intent="go"
                to={`/m/chronicle/statements?entity_id=${data.entity.id}`}
                className="text-[13px] leading-[18px]"
              >
                {phrase.relatedStatements(formatCount(data.statement_count, locale))}
              </TextLink>
            ) : undefined
          }
        />
        <PageBody className="flex flex-col gap-[20px] [&>*]:shrink-0 text-[13px] leading-[18px] text-text">
          {data && !query.error && !asOf && data.summary && (
            <EntitySummary key={data.entity.id} entityId={data.entity.id} summary={data.summary} />
          )}
          {data && !query.error && <BasicFields data={data} />}
          {asOf && (
            <div className="flex items-center gap-4 self-start rounded-sm bg-info-soft px-3 py-2" role="status">
              <AsOfNotice date={asOf} />
              <button type="button" className="text-[13px] leading-[18px] text-accent-text" onClick={() => setAsOf('')}>
                {t('backToNow')}
              </button>
            </div>
          )}
          {data && !query.error ? (
            <>
              {!asOf && <RelatedIssues kind="entity" id={id} requests={requests} />}
              {!asOf && <EntityQuestions rows={requests} />}
              <div className="grid gap-[20px] xl:grid-cols-[minmax(0,1fr)_440px] xl:items-start">
                <div className="flex min-w-0 flex-col gap-[20px] max-xl:contents">
                  {attributes.length > 0 && (
                    <section className="flex flex-col gap-[10px] max-xl:order-2">
                      <SectionTitle title={t('profile')} count={n(attributes.length)} />
                      <ProfileTable
                        attributes={attributes}
                        checkRecords={checkRecords}
                        showChecks={!asOf}
                        collapseAfter={4}
                      />
                    </section>
                  )}
                  {relations.length + incoming.length > 0 && (
                    <section className="flex flex-col gap-[10px] max-xl:order-3">
                      <SectionTitle title={t('relations')} count={n(relations.length + incoming.length)} />
                      <ProfileTable
                        relations
                        attributes={[...relations, ...incoming]}
                        checkRecords={checkRecords}
                        showChecks={!asOf}
                      />
                    </section>
                  )}
                </div>
                <div className="flex flex-col gap-[20px] max-xl:contents">
                  <div className="flex flex-col gap-[20px] max-xl:order-1">
                    <EntityOccurrences
                      key={`${id}-${asOf}`}
                      id={id}
                      asOf={asOf}
                      count={data.counts?.occurrences ?? data.occurrences.length}
                    />
                    {!asOf && <WikiTopics id={id} />}
                  </div>
                  {!asOf && (
                    <div className="max-xl:order-5">
                      <EntityChecks query={checksQuery} />
                    </div>
                  )}
                </div>
                <div className="flex flex-col gap-[20px] xl:col-span-2 max-xl:contents">
                  <div className="max-xl:order-4">
                    <EntityPeriods
                      key={`${id}-${asOf}`}
                      id={id}
                      asOf={asOf}
                      labels={new Map(data.attributes.map((a) => [a.key, a.label]))}
                    />
                  </div>
                  {STATEMENT_SECTIONS.some((section) => counts[section] > 0) && (
                    <div className="max-xl:order-6">
                      <StatementTabs key={`${id}-${asOf}`} id={id} asOf={asOf} counts={counts} />
                    </div>
                  )}
                </div>
              </div>
              <PastDay asOf={asOf} onChange={setAsOf} />
            </>
          ) : (
            <ReadStatus query={query} />
          )}
        </PageBody>
      </PageScaffold>
    </IssueOriginProvider>
  );
}

function AsOfNotice({ date }: { date: string }) {
  const phrase = useStatementPhrase();
  const [before, after = ''] = phrase.asOfNotice('\u0000').split('\u0000');
  return (
    <span className="flex flex-wrap items-baseline gap-x-[6px] text-[13px] leading-[18px] text-text">
      {before.trim() && <span>{before.trim()}</span>}
      <span className="font-mono text-[12px]">{date}</span>
      {after.trim() && <span>{after.trim()}</span>}
    </span>
  );
}

const CARD_ATTRIBUTES = ['occupation', 'lives_in', 'spouse_of', 'partner_of', 'parent_of'] as const;

function BasicFields({ data, className }: { data: ProfileView; className?: string }) {
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const names = [
    ...new Map(data.names.filter((x) => x.name !== data.entity.display_name).map((x) => [x.name, x])).values(),
  ];
  const noted = names.filter((x) => x.perspective);
  const values: Record<EntityField, string> = {
    names: names.map((x) => x.name).join(t('listJoin')),
    firstMentioned: data.entity.first_said_at ?? '',
    latest: data.entity.last_said_at ?? '',
    gender: data.gender?.value
      ? `${data.gender.value}${data.gender.source === 'address_term' ? t('inferredNote') : ''}`
      : '',
    kinship: data.kinship?.term || data.kinship?.path.map((p) => p.step).join(t('kinshipJoin')) || '',
  };
  const fields = entityFields(data.entity.type)
    .map((field) => ({ field, value: values[field] }))
    .filter(({ value }) => value !== '');
  const mono = (field: EntityField) => field === 'firstMentioned' || field === 'latest';
  const lifted = CARD_ATTRIBUTES.flatMap((key) => {
    const attribute = [...data.attributes, ...(data.incoming ?? []).map((a) => ({ ...a, incoming: true }))].find(
      (a) => a.key === key,
    );
    const current =
      attribute?.current.filter((x) => (attribute.incoming ? x.subject_id : x.object_id || x.value)) ?? [];
    return attribute && current.length ? [{ attribute, current }] : [];
  });
  const cardValue = (x: Statement, incoming?: boolean): ReactNode =>
    incoming ? (
      <NamedEntity id={x.subject_id} name={x.subject} fallback={t('dash')} />
    ) : x.object_id ? (
      <NamedEntity id={x.object_id} name={x.object} fallback={t('dash')} />
    ) : (
      x.value
    );
  const cardFields: Array<{ key: string; label: string; body: ReactNode; mono?: boolean }> = [];
  for (const { field, value } of fields) {
    if (field === 'firstMentioned' || field === 'latest') {
      if (!cardFields.some((x) => x.key.startsWith('attribute:'))) {
        for (const { attribute, current } of lifted)
          cardFields.push({
            key: `attribute:${attribute.key}`,
            label: attribute.label,
            body: current.map((x, i) => (
              <Fragment key={x.id}>
                {i > 0 && t('listJoin')}
                {cardValue(x, attribute.incoming)}
              </Fragment>
            )),
          });
      }
    }
    cardFields.push({ key: field, label: t(field), body: value, mono: mono(field) });
  }
  if (!cardFields.some((x) => x.key.startsWith('attribute:')) && lifted.length) {
    for (const { attribute, current } of lifted)
      cardFields.push({
        key: `attribute:${attribute.key}`,
        label: attribute.label,
        body: current.map((x, i) => (
          <Fragment key={x.id}>
            {i > 0 && t('listJoin')}
            {cardValue(x, attribute.incoming)}
          </Fragment>
        )),
      });
  }
  return (
    <dl
      className={cn(
        'flex flex-wrap gap-x-[24px] gap-y-[8px] rounded-md border border-border bg-surface px-[16px] py-[12px]',
        className,
        cardFields.length === 0 && 'hidden',
      )}
    >
      {cardFields.map(({ key, label, body, mono: isMono }) => (
        <div key={key} data-entity-field={key} className="flex flex-col gap-[2px]">
          <dt className="text-[12px] leading-4 text-text-muted">{label}</dt>
          <dd className={isMono ? 'font-mono text-[12px] leading-4 text-text' : 'text-[13px] leading-[18px] text-text'}>
            {body}
          </dd>
          {key === 'names' && noted.length > 0 && (
            <dd className="text-[12px] leading-4 text-text-muted">
              {noted.map((x) => phrase.nameBy(x.name, x.perspective!)).join('')}
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}

function PastDay({ asOf, onChange }: { asOf: string; onChange: (value: string) => void }) {
  const t = useStatementCopy();
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className="text-[13px] leading-[18px] text-accent-text" onClick={() => setOpen(!open)}>
        {t(asOf ? 'changePastDay' : 'viewPastDay')}
      </button>
      {open && (
        <input
          aria-label={t('asOf')}
          type="date"
          value={asOf}
          className="rounded-sm border border-border bg-surface px-3 py-[6px] text-[13px] leading-[18px]"
          onChange={(e) => {
            onChange(e.target.value);
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}
