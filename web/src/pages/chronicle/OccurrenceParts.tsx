import { Fragment, type ReactNode } from 'react';
import { STRETCHED_LINK, TextLink } from '../../components/ui/TextLink';
import { useLocale } from '../../i18n';
import type { SupportedLocale } from '../../../../src/shared/i18n/messages';
import { cn } from '../../lib/cn';
import { layoutParts, type DatedPart, type PartColumn, type PlacedPart } from './occurrencePartsLayout';
import { occurrenceHref, useStatementCopy, useStatementPhrase } from './statementRead';

export interface OccurrencePart extends DatedPart {
  title: string;
  statements: number;
  parts: number;
  people: Array<{ id: number; name: string }>;
  place: { id: number | null; name: string } | null;
}

const DAY_WIDTH = 268;
const GAP_WIDTH = 48;
const BLOCK = 'relative flex w-full min-w-0 flex-col gap-[2px] rounded-sm px-[12px] py-[8px]';
const LABEL = 'text-[12px] leading-[16px] text-text-muted';

const HAN = ['', '一', '两', '三', '四', '五', '六', '七', '八', '九'];
function dayWord(n: number, locale: SupportedLocale): string {
  if (!locale.startsWith('zh') || n < 1 || n > 99) return String(n);
  if (n < 10) return HAN[n];
  const tens = Math.floor(n / 10);
  return `${tens === 1 ? '' : HAN[tens].replace('两', '二')}十${HAN[n % 10].replace('两', '二')}`;
}

function weekday(day: string, locale: SupportedLocale): string {
  return new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}

function DayHeader({ day, withYear, locale }: { day: string; withYear: boolean; locale: SupportedLocale }) {
  return (
    <div className="flex items-baseline gap-[8px]">
      <span className="text-[13px] leading-[20px] text-text">{withYear ? day : day.slice(5)}</span>
      <span className={LABEL}>{weekday(day, locale)}</span>
    </div>
  );
}

function Details({ items, className }: { items: ReactNode[]; className: string }) {
  const locale = useLocale();
  const shown = items.filter(Boolean);
  const comma = locale.startsWith('zh') ? '，' : locale === 'ja' ? '、' : ', ';
  return shown.length ? (
    <div className={cn('text-[12px] leading-[16px]', className)}>
      {shown.map((item, i) => (
        <Fragment key={i}>
          {i > 0 && comma}
          <span>{item}</span>
        </Fragment>
      ))}
    </div>
  ) : null;
}

function PartBlock({
  part,
  days,
  context,
  dashed,
}: {
  part: OccurrencePart;
  days?: number;
  context: string;
  dashed?: boolean;
}) {
  const locale = useLocale();
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const bar = days !== undefined && days > 1;
  return (
    <div
      className={cn(
        BLOCK,
        bar
          ? 'bg-accent-soft'
          : dashed
            ? 'border border-dashed border-border-strong'
            : 'border border-border bg-surface',
      )}
    >
      <TextLink
        intent="row"
        to={`${occurrenceHref(part.id)}${context ? `?${context}` : ''}`}
        className={cn('text-[13px] leading-[20px]', STRETCHED_LINK, bar ? 'text-text' : 'text-link')}
      >
        {part.title}
      </TextLink>
      <Details
        className={bar ? 'text-text-secondary' : 'text-text-muted'}
        items={[
          bar ? phrase.partsDays(dayWord(days, locale)) : null,
          part.place?.name,
          part.people.map((p) => p.name).join(t('listJoin')),
          part.parts ? phrase.containsParts(part.parts) : null,
        ]}
      />
    </div>
  );
}

const track = (columns: PartColumn[]) => columns.map((c) => `${c.kind === 'day' ? DAY_WIDTH : GAP_WIDTH}px`).join(' ');

export function OccurrenceParts({ parts, context }: { parts: OccurrencePart[]; context: string }) {
  const locale = useLocale();
  const phrase = useStatementPhrase();
  const layout = layoutParts(parts);
  const periodLabel = (period: string) => {
    const [year, month] = period.split('-');
    const options: Intl.DateTimeFormatOptions = month
      ? { month: 'short', ...(layout.periodYears ? { year: 'numeric' } : {}) }
      : { year: 'numeric' };
    const at = new Date(Date.UTC(Number(year), month ? Number(month) - 1 : 0, 1));
    return phrase.periodUncertain(new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(at));
  };
  const block = (p: PlacedPart<OccurrencePart>) => <PartBlock part={p.part} days={p.days} context={context} />;
  return (
    <div className="flex flex-col gap-[24px]">
      {layout.placed.length > 0 && (
        <>
          <div data-parts-gantt className="hidden max-h-[70vh] overflow-auto md:block">
            <div
              className="grid w-max gap-[8px]"
              style={{ gridTemplateColumns: track(layout.columns), gridTemplateRows: 'auto' }}
            >
              {layout.columns.map((column, i) => (
                <div
                  key={`head-${i}`}
                  className="sticky top-0 z-[2] bg-canvas pb-[4px]"
                  style={{ gridColumn: i + 1, gridRow: 1 }}
                >
                  {column.kind === 'day' ? (
                    <DayHeader day={column.day} withYear={layout.columnYears} locale={locale} />
                  ) : (
                    <span className={cn(LABEL, 'block text-center')}>{phrase.partsGap(column.days)}</span>
                  )}
                </div>
              ))}
              {layout.placed.map((p) => (
                <div
                  key={p.part.id}
                  className="flex"
                  style={{ gridColumn: `${p.first + 1} / ${p.last + 2}`, gridRow: p.lane + 2 }}
                >
                  <div className="flex w-full">{block(p)}</div>
                </div>
              ))}
            </div>
          </div>
          <div data-parts-list className="flex flex-col gap-[16px] md:hidden">
            {layout.byDay.map(({ day, parts: dayParts }) => (
              <div key={day} className="flex flex-col gap-[8px]">
                <DayHeader day={day} withYear={layout.columnYears} locale={locale} />
                {dayParts.map((p) => (
                  <div key={p.part.id} className="flex">
                    {block(p)}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </>
      )}
      {(layout.uncertain.length > 0 || layout.undated.length > 0) && (
        <div className="flex flex-wrap items-start gap-x-[48px] gap-y-[24px]">
          {[
            ...layout.uncertain.map((g) => ({ key: g.period, label: periodLabel(g.period), parts: g.parts })),
            ...(layout.undated.length
              ? [{ key: 'undated', label: phrase.undatedParts(layout.undated.length), parts: layout.undated }]
              : []),
          ].map((group) => (
            <section key={group.key} className="flex flex-col gap-[8px]">
              <h3 className={cn(LABEL, 'font-normal')}>{group.label}</h3>
              <div className="flex flex-wrap gap-[8px]">
                {group.parts.map((part) => (
                  <div key={part.id} className="flex w-[268px] max-w-full">
                    <PartBlock part={part} context={context} dashed />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
