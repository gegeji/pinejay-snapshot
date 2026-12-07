import { Check, CircleAlert, FileCheck2, ShieldQuestion } from 'lucide-react';

import { message, type MessageRef } from '../../../src/shared/i18n/messages';
import { zhCN } from '../../../src/shared/i18n/resources';
import type { EventView } from '../types-events';

export type MessageRenderer = (reference: MessageRef) => string;

type ReviewOutcome = { label: string; tone: string; icon: typeof Check };
type ReviewOutcomeKey = keyof typeof zhCN.reviewOutcome;

function label(key: ReviewOutcomeKey, m?: MessageRenderer): string {
  return m ? m(message(`reviewOutcome.${key}`, {})) : zhCN.reviewOutcome[key];
}

function text(event: EventView, key: string): string {
  const value = event.detail[key];
  return typeof value === 'string' ? value : '';
}

export function reviewOutcome(event: EventView, m?: MessageRenderer): ReviewOutcome {
  if (event.kind === 'agent.review-fork-failed')
    return { label: label('failed', m), tone: 'text-danger-text', icon: CircleAlert };
  const partial = text(event, 'status') === 'partial';
  switch (text(event, 'verdict')) {
    case 'changed':
      if (partial) return { label: label('partialApplied', m), tone: 'text-text-secondary', icon: FileCheck2 };
      return { label: label('applied', m), tone: 'text-text-secondary', icon: FileCheck2 };
    case 'pending_approval':
      return {
        label: label(partial ? 'partialPendingApproval' : 'pendingApproval', m),
        tone: 'text-text-secondary',
        icon: ShieldQuestion,
      };
    case 'no_change':
      return { label: label('noChange', m), tone: 'text-text-muted', icon: Check };
    default:
      return { label: label('invalid', m), tone: 'text-danger-text', icon: CircleAlert };
  }
}
