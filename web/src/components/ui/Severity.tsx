import type { LucideIcon } from 'lucide-react';
import { cn } from '../../lib/cn';
import { StatusGlyph, glyphColor } from './StatusGlyph';

export type SeverityLevel = 'info' | 'warn' | 'error' | 'critical';

export interface SeverityProps {
  level: SeverityLevel;
  label: string;
  icon?: LucideIcon;
  size?: 'sm' | 'md';
  appearance?: 'chip' | 'text';
  live?: 'off' | 'polite' | 'assertive';
  className?: string;
}

const SIZES = {
  sm: { icon: 14, text: 'text-meta' },
  md: { icon: 16, text: 'text-row' },
} as const;

const SOFT: Record<SeverityLevel, string> = {
  info: 'bg-info-soft',
  warn: 'bg-warning-soft',
  error: 'bg-danger-soft',
  critical: 'bg-danger-soft',
};

export function Severity({
  level,
  label,
  icon: Icon,
  size = 'md',
  appearance = 'text',
  live,
  className,
}: SeverityProps) {
  const s = SIZES[size];
  const role = level === 'critical' ? 'alert' : 'status';
  const ariaLive = live ?? (level === 'critical' ? 'assertive' : 'polite');
  const soft = level === 'critical' || appearance === 'chip';
  return (
    <span
      data-severity={level}
      role={role}
      aria-live={ariaLive}
      className={cn(
        'inline-flex items-center gap-[6px] whitespace-nowrap text-text',
        soft && cn('rounded-xs py-1 pl-2 pr-[10px]', SOFT[level]),
        s.text,
        className,
      )}
    >
      {Icon ? (
        <Icon size={s.icon} aria-hidden style={{ color: glyphColor(level) }} />
      ) : (
        <StatusGlyph level={level === 'warn' ? 'warn' : level} size={s.icon} />
      )}
      <span className={level === 'critical' ? 'font-semibold' : undefined}>{label}</span>
      <span className="sr-only">severity: {level}</span>
    </span>
  );
}
