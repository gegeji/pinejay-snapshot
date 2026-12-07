import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';

import { useDocumentVisible } from '../../hooks/useDocumentVisible';
import { useMessage } from '../../i18n';
import { message } from '../../../../src/shared/i18n/messages';
import { cn } from '../../lib/cn';

export interface DataFreshnessInfo {
  dataAt: number | null;
  fromSnapshot?: boolean;
  failed?: boolean;
}

function useMinuteClock(): number {
  const visible = useDocumentVisible();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [visible]);
  return now;
}

export function DataFreshness({ dataAt, fromSnapshot = false, failed = false }: DataFreshnessInfo) {
  const m = useMessage();
  const now = useMinuteClock();
  const row = 'flex h-[16px] items-center gap-[6px] text-[12px] leading-[16px] text-text-muted';
  if (dataAt === null) return <div data-page-freshness="" data-freshness-state="none" className={row} />;

  const minutes = Math.max(0, Math.floor((now - dataAt) / 60_000));
  const hours = Math.floor(minutes / 60);
  const ago =
    minutes < 1
      ? null
      : minutes < 60
        ? m(message('shell.freshness.ago.minutes', { n: minutes }))
        : hours < 24
          ? m(message('shell.freshness.ago.hours', { n: hours }))
          : m(message('shell.freshness.ago.days', { n: Math.floor(hours / 24) }));

  const state = failed ? 'failed' : fromSnapshot ? 'refreshing' : 'updated';
  const text =
    state === 'refreshing'
      ? ago === null
        ? m(message('shell.freshness.refreshingNow', {}))
        : m(message('shell.freshness.refreshing', { ago }))
      : state === 'updated'
        ? ago === null
          ? m(message('shell.freshness.updatedNow', {}))
          : m(message('shell.freshness.updated', { ago }))
        : ago === null
          ? m(message('shell.freshness.staleNow', {}))
          : m(message('shell.freshness.stale', { ago }));

  return (
    <div data-page-freshness="" data-freshness-state={state} className={row}>
      {state === 'refreshing' ? (
        <RefreshCw aria-hidden="true" size={13} strokeWidth={2.2} className={cn('shrink-0 motion-safe:animate-spin')} />
      ) : null}
      <span>{text}</span>
    </div>
  );
}
