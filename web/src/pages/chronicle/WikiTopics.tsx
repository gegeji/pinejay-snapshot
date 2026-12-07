import { Link } from 'react-router-dom';

import { useIsNarrow } from '../../components/ui/PageScaffold';
import { ROW_HOVER, STRETCHED_LINK } from '../../components/ui/TextLink';
import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import { useLocale } from '../../i18n';
import { cn } from '../../lib/cn';
import { wikiPagePath } from '../wiki/wikiFormat';
import { formatCount } from './auditShared';
import { CARD, SectionTitle } from './entityProfileTables';
import { useStatementCopy } from './statementRead';

interface WikiTopic {
  readonly pageId: string;
  readonly title: string;
  readonly note: string;
  readonly updatedAt: string;
}

function topicsOf(payload: unknown): WikiTopic[] {
  const topics = (payload as { topics?: unknown } | null)?.topics;
  return Array.isArray(topics) ? (topics as WikiTopic[]) : [];
}

export function WikiTopics({ id }: { id: string | number }) {
  const t = useStatementCopy();
  const locale = useLocale();
  const narrow = useIsNarrow();
  const query = useChronicleQuery(`/api/chronicle/wiki-topics/${encodeURIComponent(String(id))}`, {
    identityBound: true,
  });
  const topics = query.error ? [] : topicsOf(query.payload);
  if (topics.length === 0) return null;
  return (
    <section data-wiki-topics className="flex flex-col gap-2">
      <SectionTitle title={t('wikiTopics')} count={formatCount(topics.length, locale)} />
      <div className={cn(CARD, 'p-[4px]')}>
        {topics.map((topic) => (
          <div
            key={topic.pageId}
            className={cn('relative flex items-start gap-[10px] rounded-sm px-[12px] py-[9px]', ROW_HOVER)}
          >
            <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
              <Link
                to={wikiPagePath(topic.pageId)}
                className={cn('break-words text-[12px] leading-[16px] text-text', STRETCHED_LINK)}
              >
                {topic.title}
              </Link>
              <span className="text-[12px] leading-[16px] text-text-muted">{topic.note}</span>
            </div>
            <span className="shrink-0 font-mono text-[12px] leading-[16px] text-text-muted">
              {narrow ? topic.updatedAt.slice(5, 10) : topic.updatedAt.slice(0, 10)}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
