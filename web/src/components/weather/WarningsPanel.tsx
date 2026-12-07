import { useState } from 'react';

import { message } from '../../../../src/shared/i18n/messages';
import type { WeatherHistoryRow, WeatherWarning } from '../../../../src/shared/contracts/shared/weather-wire';
import { useMessage } from '../../i18n';
import { DisclosureToggle } from '../ui/DisclosureToggle';
import { WarningBadge } from './WarningBadge';

export function formatMoment(iso: string | null, timeZone: string): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '–';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('month')}–${get('day')} ${get('hour')}:${get('minute')}`;
}

function endKey(row: WeatherHistoryRow) {
  switch (row.endReason) {
    case 'cleared':
      return 'weatherPanel.end.cleared' as const;
    case 'replaced':
      return 'weatherPanel.end.replaced' as const;
    case 'source-switched':
      return 'weatherPanel.end.source-switched' as const;
    case 'registration-changed':
      return 'weatherPanel.end.registration-changed' as const;
    default:
      return 'weatherPanel.end.active' as const;
  }
}

export function WarningsPanel({
  warnings,
  history,
  timeZone,
  darkGround,
}: {
  warnings: readonly WeatherWarning[];
  history: readonly WeatherHistoryRow[];
  timeZone: string;
  darkGround: boolean;
}) {
  const m = useMessage();
  const [open, setOpen] = useState(false);
  return (
    <section className="flex flex-col gap-[8px]" data-warnings-panel>
      <div className="flex items-start gap-[8px]">
        <h3 className="shrink-0 text-[15px] font-semibold leading-[20px] text-text">
          {m(message('weatherPanel.warningsLabel', {}))}
        </h3>
        <div className="flex min-w-0 grow flex-col gap-[6px]">
          {warnings.length === 0 ? (
            <span className="text-row text-text-secondary">{m(message('weatherPanel.noWarnings', {}))}</span>
          ) : (
            warnings.map((warning, index) => (
              <div key={`${warning.id}:${index}`} className="flex items-start gap-[8px]" data-warning={warning.id}>
                <WarningBadge warning={warning} darkGround={darkGround} />
                <div className="flex min-w-0 flex-col">
                  <a
                    href={warning.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-row font-semibold text-link no-underline"
                  >
                    {warning.headline}
                  </a>
                  <span className="text-meta text-text-muted">
                    {warning.expiresAt
                      ? m(
                          message('weatherPanel.warningTimes', {
                            issued: formatMoment(warning.issuedAt, timeZone),
                            expires: formatMoment(warning.expiresAt, timeZone),
                          }),
                        )
                      : m(message('weatherPanel.warningIssued', { issued: formatMoment(warning.issuedAt, timeZone) }))}
                  </span>
                </div>
              </div>
            ))
          )}
        </div>
        {history.length === 0 ? (
          <span className="shrink-0 text-meta text-text-muted">{m(message('weatherPanel.noHistory', {}))}</span>
        ) : (
          <DisclosureToggle expanded={open} onToggle={() => setOpen((v) => !v)}>
            {m(message('weatherPanel.historyToggle', { count: String(history.length) }))}
          </DisclosureToggle>
        )}
      </div>
      {open
        ? history.map((row, index) => (
            <div
              key={`${row.startedAt}:${index}`}
              className="flex items-center gap-[12px] border-b border-border py-[6px] last:border-b-0"
              data-history-row
            >
              <div className="flex min-w-0 grow flex-col">
                <a href={row.url} target="_blank" rel="noreferrer" className="text-row text-link no-underline">
                  {row.headline}
                </a>
                <span className="text-meta text-text-muted">
                  {row.endedAt
                    ? m(
                        message('weatherPanel.historyRange', {
                          start: formatMoment(row.startedAt, timeZone),
                          end: formatMoment(row.endedAt, timeZone),
                        }),
                      )
                    : m(message('weatherPanel.historyOngoing', { start: formatMoment(row.startedAt, timeZone) }))}
                </span>
              </div>
              <span className="shrink-0 text-meta text-text-muted">{m(message(endKey(row), {}))}</span>
            </div>
          ))
        : null}
    </section>
  );
}
