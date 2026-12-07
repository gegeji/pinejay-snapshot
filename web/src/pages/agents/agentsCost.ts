import { message } from '../../../../src/shared/i18n/messages';
import type { useMessage } from '../../i18n';

type MessageRenderer = ReturnType<typeof useMessage>;

export function costText(usd: number | null | undefined, estimated: boolean, m: MessageRenderer): string | null {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return null;
  const body = `$${usd.toFixed(2)}`;
  return estimated ? m(message('common.costAbout', { amount: body })) : body;
}
