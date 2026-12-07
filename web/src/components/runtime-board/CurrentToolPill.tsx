import { cn } from '../../lib/cn';
import { useMessage } from '../../i18n';
import { message } from '../../../../src/shared/i18n/messages';

export interface CurrentToolPillProps {
  tool: string;
  elapsedMs: number;
  declaredTimeoutMs: number;
  className?: string;
}

function formatElapsed(ms: number, render: ReturnType<typeof useMessage>): string {
  if (ms < 1000) return render(message('currentTool.lessThanSecond', {}));
  if (ms < 60_000) return render(message('currentTool.seconds', { n: Math.floor(ms / 1000) }));
  if (ms < 3_600_000) {
    const m = Math.floor(ms / 60_000);
    const s = Math.floor((ms % 60_000) / 1000);
    return s > 0
      ? render(message('currentTool.minutes', { minutes: m, seconds: s }))
      : render(message('currentTool.minutesWhole', { minutes: m }));
  }
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return m > 0
    ? render(message('currentTool.hours', { hours: h, minutes: m }))
    : render(message('currentTool.hoursWhole', { hours: h }));
}

export function CurrentToolPill({ tool, elapsedMs, declaredTimeoutMs, className }: CurrentToolPillProps) {
  const m = useMessage();
  const overtime = declaredTimeoutMs > 0 && elapsedMs > declaredTimeoutMs;
  return (
    <span
      data-current-tool={tool}
      data-tool-overtime={overtime ? 'true' : 'false'}
      className={cn('inline-flex items-center gap-1.5 text-meta', 'text-text-muted', className)}
    >
      <span aria-hidden className={cn('size-1.5 rounded-full', overtime ? 'bg-warning' : 'bg-current')} />
      <span>{tool}</span>
      <span className="text-mono tabular-nums">{formatElapsed(elapsedMs, m)}</span>
    </span>
  );
}
