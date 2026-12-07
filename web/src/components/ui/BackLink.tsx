import type { MouseEvent, MouseEventHandler, ReactNode } from 'react';
import { Link, useLocation, useNavigate, useResolvedPath, type To } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import { cn } from '../../lib/cn';
import { previousStep } from '../../lib/navigationHistory';

const BACK_LINK_CLASS =
  'inline-flex w-fit max-w-full items-center gap-[2px] rounded-xs text-[13px] leading-[18px] text-text-secondary outline-none transition-colors hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

type Target =
  { to: To; onClick?: MouseEventHandler<HTMLElement> } | { to?: undefined; onClick: MouseEventHandler<HTMLElement> };

export function BackLink({ children, className, to, onClick }: { children: ReactNode; className?: string } & Target) {
  if (to !== undefined) {
    return (
      <HistoryBackLink to={to} onClick={onClick} className={className}>
        {children}
      </HistoryBackLink>
    );
  }
  return (
    <button type="button" onClick={onClick} data-back-link className={cn(BACK_LINK_CLASS, className)}>
      <ChevronLeft size={16} aria-hidden className="shrink-0" />
      <span className="min-w-0 truncate">{children}</span>
    </button>
  );
}

function HistoryBackLink({
  children,
  className,
  to,
  onClick,
}: {
  children: ReactNode;
  className?: string;
  to: To;
  onClick?: MouseEventHandler<HTMLElement>;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const target = useResolvedPath(to);
  const previous = previousStep();
  const behind =
    previous && !(previous.pathname === location.pathname && previous.search === location.search) ? previous : null;
  const origin = behind && (behind.title !== null || behind.pathname === target.pathname) ? behind : null;
  const label = origin?.title ?? children;
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!origin) return;
    event.preventDefault();
    void navigate(-1);
  };
  return (
    <Link to={to} onClick={handleClick} data-back-link className={cn(BACK_LINK_CLASS, className)}>
      <ChevronLeft size={16} aria-hidden className="shrink-0" />
      <span className="min-w-0 truncate">{label}</span>
    </Link>
  );
}
