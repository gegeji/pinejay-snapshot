import type { MouseEventHandler, ReactNode } from 'react';
import { Link, type To } from 'react-router-dom';
import { ArrowRight, ExternalLink } from 'lucide-react';
import { cn } from '../../lib/cn';

export type TextLinkIntent = 'go' | 'plain' | 'external' | 'inline' | 'row' | 'action' | 'secondary';

type Target =
  | { to: To; state?: unknown; href?: never; onClick?: never }
  | { href: string; to?: never; state?: never; onClick?: never }
  | { onClick: MouseEventHandler<HTMLButtonElement>; to?: never; state?: never; href?: never };

type Extra = {
  title?: string;
  'aria-label'?: string;
  'aria-expanded'?: boolean;
  [data: `data-${string}`]: string | undefined;
};

const FOCUS =
  'rounded-[4px] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';
const PILL = 'group -mx-[8px] inline-flex w-fit items-center px-[8px] py-[2px] transition-colors hover:bg-hover';
const HOVER_UNDERLINE = 'hover:underline hover:decoration-1 hover:underline-offset-[3px]';

const INTENT_CLASS: Record<TextLinkIntent, string> = {
  go: cn(PILL, 'gap-[4px] text-link', HOVER_UNDERLINE),
  external: cn(PILL, 'gap-[4px] text-link', HOVER_UNDERLINE),
  plain: cn('relative z-[1] text-link', HOVER_UNDERLINE),
  inline: 'relative z-[1] text-link underline decoration-link/35 decoration-1 underline-offset-4 hover:decoration-link',
  row: 'text-text hover:text-text',
  action: cn(
    PILL,
    'relative z-[1] text-accent-text disabled:pointer-events-none disabled:text-text-disabled',
    HOVER_UNDERLINE,
  ),
  secondary: cn(
    PILL,
    'relative z-[1] text-text-secondary disabled:pointer-events-none disabled:text-text-disabled',
    HOVER_UNDERLINE,
  ),
};

export const STRETCHED_LINK = 'after:absolute after:inset-0';
export const ROW_HOVER = 'relative transition-colors hover:bg-hover';

export function textLinkClass(intent: TextLinkIntent, className?: string): string {
  return cn(FOCUS, INTENT_CLASS[intent], className);
}

const WEB_ADDRESS = /^(?:https?:)?\/\//i;

function content(intent: TextLinkIntent, children: ReactNode, truncate: boolean): ReactNode {
  if (intent === 'inline' || intent === 'plain' || intent === 'row' || intent === 'action' || intent === 'secondary')
    return children;
  return (
    <>
      <span className={truncate ? 'min-w-0 truncate' : undefined}>{children}</span>
      {intent === 'go' ? (
        <ArrowRight size={14} aria-hidden className="shrink-0 transition-transform group-hover:translate-x-[2px]" />
      ) : null}
      {intent === 'external' ? <ExternalLink size={14} aria-hidden className="shrink-0" /> : null}
    </>
  );
}

export function TextLink({
  intent,
  children,
  className,
  to,
  state,
  href,
  onClick,
  disabled,
  truncate = false,
  ...extra
}: {
  intent: TextLinkIntent;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  truncate?: boolean;
} & Target &
  Extra) {
  const classes = textLinkClass(intent, cn(truncate && 'min-w-0 max-w-full', className));
  const body = content(intent, children, truncate);
  if (to !== undefined) {
    return (
      <Link to={to} state={state} className={classes} {...extra}>
        {body}
      </Link>
    );
  }
  if (href !== undefined) {
    const newTab = intent === 'external' && WEB_ADDRESS.test(href);
    return (
      <a
        href={href}
        target={newTab ? '_blank' : undefined}
        rel={newTab ? 'noreferrer' : undefined}
        className={classes}
        {...extra}
      >
        {body}
      </a>
    );
  }
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={classes} {...extra}>
      {body}
    </button>
  );
}
