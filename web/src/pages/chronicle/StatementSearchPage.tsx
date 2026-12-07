import { Link, useSearchParams } from 'react-router-dom';
import { SearchField } from '../../components/ui/TextField';
import { TabCount, tabClass } from '../../components/ui/TabCount';
import { useState } from 'react';
import { isMultiSection, useChronicleQuery } from '../../hooks/useChronicleQuery';
import {
  EmptyLine,
  ReadSection,
  ReadShell,
  ReadStatus,
  StatementTable,
  entityHref,
  occurrenceHref,
  fragmentHref,
  useEntityTypeLabel,
  useStatementCopy,
  useStatementPhrase,
  type Statement,
} from './statementRead';

const GROUP = 'flex flex-col rounded-md border border-border bg-surface p-[4px]';
const ROW = 'flex items-baseline gap-[16px] rounded-sm px-[12px] py-[8px] text-[13px] leading-[18px]';

export default function StatementSearchPage() {
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const typeLabel = useEntityTypeLabel();
  const [params, setParams] = useSearchParams();
  const q = params.get('q') || '';
  const query = useChronicleQuery(q.trim() ? `/api/chronicle/search?${new URLSearchParams({ q })}` : null, {
    identityBound: true,
  });
  const data = isMultiSection(query.payload) ? query.payload : null;
  const rows = (heading: string) => data?.sections.find((s) => s.heading === heading)?.table.rows || [];
  const entities = rows('Entities').filter((e) => e.type !== 'occurrence');
  const happened = rows('Entities').filter((e) => e.type === 'occurrence');
  const fragments = rows('Fragments');
  const [section, setSection] = useState('all');
  const visible = (key: string) => section === 'all' || section === key;
  const statements = rows('Statements').filter(
    (row): row is Record<string, unknown> & Statement =>
      typeof row.id === 'number' &&
      typeof row.fragment_id === 'number' &&
      typeof row.subject_id === 'number' &&
      typeof row.content === 'string' &&
      typeof row.kind === 'string' &&
      typeof row.said_at === 'string' &&
      typeof row.rank === 'string',
  );
  const counts = {
    entity: entities.length,
    happened: happened.length,
    title: statements.length,
    raw: fragments.length,
  };
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const found = Boolean(data) && !query.error;
  return (
    <ReadShell
      title={t('search')}
      header={
        <div className="flex flex-col gap-[12px]">
          <SearchField
            aria-label={t('search')}
            placeholder={t('searchHint')}
            value={q}
            onChange={(e) => setParams(e.target.value ? { q: e.target.value } : {})}
            wrapperClassName="w-full md:max-w-[576px]"
          />
          {found && total > 0 && (
            <nav aria-label={t('search')} className="-mb-[4px] flex gap-[24px] overflow-x-auto">
              {(['all', 'entity', 'happened', 'title', 'raw'] as const).map((key) => {
                const count = key === 'all' ? total : counts[key];
                return (
                  <button
                    key={key}
                    aria-pressed={section === key}
                    className={tabClass(section === key)}
                    onClick={() => setSection(key)}
                  >
                    <span>{t(key)}</span>
                    <TabCount>{count}</TabCount>
                  </button>
                );
              })}
            </nav>
          )}
        </div>
      }
    >
      {found ? (
        total === 0 ? (
          <EmptyLine />
        ) : (
          <>
            {visible('entity') && entities.length > 0 && (
              <ReadSection title={t('entity')} count={entities.length}>
                <div className={GROUP}>
                  {entities.map((e) => (
                    <div key={String(e.id)} className={ROW}>
                      <Link
                        to={entityHref(Number(e.id))}
                        className="min-w-0 flex-1 text-link md:w-[220px] md:flex-none"
                      >
                        {String(e.display_name)}
                      </Link>
                      <span className="shrink-0 text-right text-[12px] leading-[16px] text-text-muted md:text-left">
                        {e.ended === true ? phrase.entityEnded(typeLabel(String(e.type))) : typeLabel(String(e.type))}
                      </span>
                    </div>
                  ))}
                </div>
              </ReadSection>
            )}
            {visible('happened') && happened.length > 0 && (
              <ReadSection title={t('happened')} count={happened.length}>
                <div className={GROUP}>
                  {happened.map((e) => (
                    <div key={String(e.id)} className={ROW}>
                      <Link to={occurrenceHref(Number(e.id))} className="min-w-0 text-link">
                        {String(e.display_name)}
                      </Link>
                    </div>
                  ))}
                </div>
              </ReadSection>
            )}
            {visible('title') && statements.length > 0 && (
              <ReadSection title={t('title')} count={statements.length}>
                <StatementTable statements={statements} variant="search" />
              </ReadSection>
            )}
            {visible('raw') && fragments.length > 0 && (
              <ReadSection title={t('raw')} count={fragments.length}>
                <div className={GROUP}>
                  {fragments.map((f) => (
                    <Link key={String(f.id)} to={fragmentHref(Number(f.id))} className={ROW}>
                      <span className="w-[96px] shrink-0 text-[12px] leading-[16px] text-text-muted">
                        {String(f.conversation_date || t('unknown'))}
                      </span>
                      <span className="min-w-0 text-link">{String(f.text_preview || '')}</span>
                    </Link>
                  ))}
                </div>
              </ReadSection>
            )}
          </>
        )
      ) : q.trim() ? (
        <ReadStatus query={query} />
      ) : null}
    </ReadShell>
  );
}
