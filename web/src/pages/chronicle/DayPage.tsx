import { Link, useNavigate, useParams } from 'react-router-dom';
import { BackLink } from '../../components/ui/BackLink';
import { TextLink } from '../../components/ui/TextLink';
import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import { useLocale } from '../../i18n';
import { useDraftCopy } from './draftReview';
import {
  EmptyLine,
  ReadShell,
  ReadStatus,
  StatementState,
  fragmentHref,
  occurrenceHref,
  readView,
  useStatementCopy,
  useStatementPhrase,
  type Statement,
} from './statementRead';
interface DayView {
  view: 'day';
  date: string;
  previous: string | null;
  next: string | null;
  fragments: Array<{
    id: number;
    raw_text: string;
    said_at?: string | null;
    created_at: string;
    statement_status?: string | null;
    statement_note?: string | null;
    version?: { version: number; total: number } | null;
    statements: Statement[];
  }>;
  occurrences: Array<{ id: number; title: string }>;
}

function weekday(date: string, locale: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  const day = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(day.getTime())
    ? ''
    : new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(day);
}

export default function DayPage() {
  const t = useStatementCopy();
  const draftCopy = useDraftCopy();
  const phrase = useStatementPhrase();
  const locale = useLocale();
  const { date = '' } = useParams();
  const navigate = useNavigate();
  const query = useChronicleQuery(date ? `/api/chronicle/days/${encodeURIComponent(date)}` : null, {
    identityBound: true,
  });
  const data = readView<DayView>(query.payload, 'day');
  return (
    <ReadShell
      title={data?.date || t('day')}
      count={data ? weekday(data.date, locale) : undefined}
      back={<BackLink to="/m/chronicle/timeline">{t('backTimeline')}</BackLink>}
      header={
        data && !query.error ? (
          <nav className="flex flex-wrap items-center gap-x-[16px] gap-y-[8px]">
            <input
              type="date"
              aria-label={t('day')}
              value={data.date}
              onChange={(e) => {
                if (e.target.value) navigate(`/m/chronicle/day/${e.target.value}`);
              }}
              className="h-[32px] rounded-sm bg-surface px-[10px] text-[13px] leading-[18px] shadow-[inset_0_0_0_1px_var(--border-strong)]"
            />
            {data.previous && (
              <TextLink intent="action" to={`/m/chronicle/day/${data.previous}`}>
                {phrase.previousDay(data.previous)}
              </TextLink>
            )}
            {data.next && (
              <TextLink intent="action" to={`/m/chronicle/day/${data.next}`}>
                {phrase.nextDay(data.next)}
              </TextLink>
            )}
          </nav>
        ) : undefined
      }
    >
      {data && !query.error ? (
        <>
          <div className="flex flex-wrap gap-x-[24px] gap-y-[8px] text-text-secondary">
            <span>{phrase.fragments(data.fragments.length)}</span>
            <span>{phrase.count(data.fragments.reduce((n, f) => n + f.statements.length, 0))}</span>
            {data.occurrences.length > 0 && <span>{t('mentionedEvents')}</span>}
            {data.occurrences.map((o) => (
              <TextLink key={o.id} intent="inline" to={occurrenceHref(o.id)}>
                {o.title}
              </TextLink>
            ))}
          </div>
          {data.fragments.length === 0 ? (
            <EmptyLine />
          ) : (
            <div className="day-wrap">
              <div className="day-table">
                <div className="day-grid day-header px-[12px] py-[8px] text-[12px] leading-[16px] text-text-muted">
                  <span>{t('said')}</span>
                  <span>{t('raw')}</span>
                  <span>{t('recordedStatements')}</span>
                </div>
                {data.fragments.map((f) => (
                  <article
                    key={f.id}
                    className="day-grid day-article flex flex-col gap-[12px] rounded-md border border-border bg-surface p-4"
                  >
                    <div className="flex items-baseline justify-between gap-2 md:flex-col md:items-start md:justify-start md:gap-[2px]">
                      <span className="text-[13px] font-semibold leading-[18px]">
                        {f.said_at || data.date}
                        {f.version ? (
                          <span className="ml-2 font-normal text-text-muted md:ml-0 md:block">
                            {draftCopy('versionOf', { version: f.version.version, total: f.version.total })}
                          </span>
                        ) : null}
                      </span>
                      <TextLink intent="go" to={fragmentHref(f.id)} className="self-start text-[12px]">
                        {t('openFragment')}
                      </TextLink>
                    </div>
                    <p className="whitespace-pre-wrap break-words text-[13px] leading-[22px]">{f.raw_text}</p>
                    <div className="flex min-w-0 flex-col gap-[12px] border-t border-border pt-[12px] md:border-t-0 md:pt-0">
                      {f.statements.map((s) => (
                        <div key={s.id} className="grid grid-cols-[76px_minmax(0,1fr)] gap-[12px]">
                          <span className="text-[12px] leading-[18px] text-text-muted">
                            {t(
                              s.kind === 'happened'
                                ? 'happenedKind'
                                : s.kind === 'view' || s.kind === 'plan'
                                  ? s.kind
                                  : 'fact',
                            )}
                          </span>
                          <div>
                            <Link
                              to={fragmentHref(s.fragment_id, s.id)}
                              className={`break-words ${s.rank === 'deprecated' ? 'text-danger-text line-through' : 'text-link'}`}
                            >
                              {s.content}
                            </Link>
                            {(s.rank !== 'normal' || s.hedged || s.retracted_at) && <StatementState statement={s} />}
                            {s.holder && (
                              <p className="flex gap-[6px] text-[12px] text-text-muted">
                                <span>{t('holder')}</span>
                                <span>{s.holder}</span>
                              </p>
                            )}
                          </div>
                        </div>
                      ))}
                      {!f.statements.length && (
                        <p className="text-text-muted">
                          {t('empty')}
                          {f.statement_note && <span className="mt-1 block">{f.statement_note}</span>}
                        </p>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            </div>
          )}
        </>
      ) : (
        <ReadStatus query={query} />
      )}
    </ReadShell>
  );
}
