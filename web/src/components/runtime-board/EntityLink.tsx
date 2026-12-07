import { useNavigate } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import { textLinkClass } from '../ui/TextLink';
import { useMessage } from '../../i18n';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import { cn } from '../../lib/cn';
import { groupPath, issuesPath, sessionPath } from '../../lib/links';

export type EntityKind = 'event' | 'session' | 'agent_group' | 'issue';

export interface EntityLinkProps {
  kind: EntityKind;
  id: string;
  fromEventId?: string | null;
  children?: React.ReactNode;
  className?: string;
  intent?: 'go' | 'inline';
}

export function EntityLink({ kind, id, fromEventId, children, className, intent = 'go' }: EntityLinkProps) {
  const navigate = useNavigate();
  const m = useMessage();
  const labels: Record<EntityKind, MessageRef> = {
    event: message('semanticCopy.entityEvent', {}),
    session: message('semanticCopy.entitySession', {}),
    agent_group: message('semanticCopy.entityGroup', {}),
    issue: message('semanticCopy.entityIssue', {}),
  };

  function go(): void {
    switch (kind) {
      case 'agent_group':
        navigate(groupPath(id));
        return;
      case 'session':
        navigate(sessionPath(id));
        return;
      case 'issue':
        navigate(issuesPath({ issueKey: id }));
        return;
      case 'event':
        navigate(issuesPath({ eventId: id, fromEventId: fromEventId ?? undefined }));
        return;
    }
  }

  return (
    <button
      type="button"
      onClick={go}
      data-entity-kind={kind}
      data-entity-id={id}
      data-session-id={kind === 'session' ? id : undefined}
      data-issue-key={kind === 'issue' ? id : undefined}
      className={textLinkClass(intent, cn(children === undefined && 'text-mono', className))}
    >
      <span>{children ?? `${m(labels[kind])}: ${id}`}</span>
      {intent === 'go' ? (
        <ArrowRight size={14} aria-hidden className="shrink-0 transition-transform group-hover:translate-x-[2px]" />
      ) : null}
    </button>
  );
}
