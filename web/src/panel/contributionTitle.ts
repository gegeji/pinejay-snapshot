import { isParameterlessMessageKey, type MessageRef } from '../../../src/shared/i18n/messages';
import type { WebPanelContribution } from './contributions';

export function contributionTitle(contribution: WebPanelContribution, m: (reference: MessageRef) => string): string {
  const parameterless = isParameterlessMessageKey as (key: string) => boolean;
  return parameterless(contribution.titleKey)
    ? m({ key: contribution.titleKey, params: {} } as never)
    : contribution.id;
}
