import { message } from '../../../../src/shared/i18n/messages';
import type { MessageRenderer } from './auditShared';
import { labelValue } from './displayLabels';

const COLUMN_NAMES = [
  'canonical_name',
  'display_name',
  'aliases',
  'metadata',
  'title',
  'summary',
  'date_text',
  'content',
] as const;

export function columnLabel(column: string, m: MessageRenderer): string {
  const known = COLUMN_NAMES.find((name) => name === column);
  return known ? m(message(`chronicleRecordAudit.column_name.${known}`, {})) : labelValue(column);
}
