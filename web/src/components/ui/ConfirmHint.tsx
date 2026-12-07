import type { ReactNode } from 'react';
import { Shield } from 'lucide-react';
import { cn } from '../../lib/cn';

export function ConfirmHint({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      data-confirm-hint
      className={cn('inline-flex items-center gap-[4px] text-[12px] leading-[16px] text-text-muted', className)}
    >
      <Shield size={14} aria-hidden className="shrink-0" />
      {children}
    </span>
  );
}
