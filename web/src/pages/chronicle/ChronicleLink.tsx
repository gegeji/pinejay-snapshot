import type { ReactNode } from 'react';
import { textLinkClass } from '../../components/ui/TextLink';
import { Link } from 'react-router-dom';

export type ChronicleKind = 'event' | 'entity' | 'fragment';

export function ChronicleLink({
  kind,
  id,
  label,
  ariaLabel,
  className,
}: {
  kind: ChronicleKind;
  id: number | string;
  label: ReactNode;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <Link to={`/m/chronicle/${kind}/${id}`} aria-label={ariaLabel} className={className ?? textLinkClass('inline')}>
      {label}
    </Link>
  );
}
