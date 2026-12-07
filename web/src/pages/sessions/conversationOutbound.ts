import type { DrawerOutboundMsg } from '../../hooks/useSessionDetail';
import { parseRuntimeTimestamp } from '../../lib/format';

function timestampValue(value: string): number {
  return parseRuntimeTimestamp(value)?.getTime() ?? Number.POSITIVE_INFINITY;
}

export function mergeConversationOutbound(
  conversationRows: DrawerOutboundMsg[],
  drawerRows: DrawerOutboundMsg[],
  loadedFrom: string | null,
): DrawerOutboundMsg[] {
  const from = loadedFrom ? timestampValue(loadedFrom) : null;
  const rows = [
    ...conversationRows,
    ...drawerRows.filter((row) => row.in_reply_to === null && (from === null || timestampValue(row.timestamp) >= from)),
  ];
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}
