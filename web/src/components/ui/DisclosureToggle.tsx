import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { cn } from '../../lib/cn';

export function DisclosureToggle({
  expanded,
  onToggle,
  children,
  className,
}: {
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
  className?: string;
}) {
  const Icon = expanded ? ChevronDown : ChevronRight;
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className={cn(
        '-mx-[8px] inline-flex items-center gap-[4px] self-start rounded-xs px-[8px] py-[2px] text-left text-row text-text-secondary transition-colors outline-none hover:bg-hover hover:text-text focus-visible:outline-2 focus-visible:outline-accent',
        className,
      )}
    >
      <Icon size={12} aria-hidden className="shrink-0 text-text-muted" />
      <span>{children}</span>
    </button>
  );
}
