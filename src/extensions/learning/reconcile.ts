export type LegacyLearningClassification =
  'committed' | 'visible_state_rejected' | 'command_only' | 'visible_without_command' | 'duplicate' | 'unsettled';

export interface LegacyOutboundRow {
  id: string;
  seq: number;
  in_reply_to: string | null;
  timestamp: string;
  kind: string;
  content: string;
}

export interface LegacyDeliveryReceipt {
  message_out_id: string;
  platform_message_id: string | null;
  status: string;
  delivered_at: string;
  last_error: string | null;
}

export interface LegacyLearningRecord {
  classification: LegacyLearningClassification;
  command: LegacyOutboundRow | null;
  visible: LegacyOutboundRow | null;
  receipt: LegacyDeliveryReceipt | null;
  event: 'teaching_delivered' | 'enter_detour' | 'return_to_main' | 'advance_main_path' | null;
  update: Record<string, unknown> | null;
  reason: string;
}

const VISIBLE_EVENTS = new Set(['teaching_delivered', 'enter_detour', 'return_to_main', 'advance_main_path']);

function parse(raw: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(raw) as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function visibleText(row: LegacyOutboundRow): string {
  const content = parse(row.content);
  if (!content || content.type === 'learning_activity' || content.type === 'learning_feedback') return '';
  const text =
    typeof content.text === 'string' ? content.text : typeof content.markdown === 'string' ? content.markdown : '';
  return text.trim();
}

function isVisibleTutorReply(row: LegacyOutboundRow): boolean {
  return (row.kind === 'chat' || row.kind === 'chat-sdk') && visibleText(row).length > 0;
}

export function classifyLegacyLearningHistory(
  outbound: LegacyOutboundRow[],
  receipts: LegacyDeliveryReceipt[],
): LegacyLearningRecord[] {
  const ordered = [...outbound].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
  const receiptById = new Map(receipts.map((receipt) => [receipt.message_out_id, receipt]));
  const visible = ordered.filter(isVisibleTutorReply);
  const usedVisibleIds = new Set<string>();
  const seenSources = new Set<string>();
  const records: LegacyLearningRecord[] = [];

  for (const command of ordered) {
    if (command.kind !== 'learning_command') continue;
    const content = parse(command.content);
    if (content?.type !== 'update_learning_state') continue;
    const update =
      typeof content.update === 'object' && content.update !== null && !Array.isArray(content.update)
        ? (content.update as Record<string, unknown>)
        : null;
    const event = typeof update?.event === 'string' && VISIBLE_EVENTS.has(update.event) ? update.event : null;
    if (!event) continue;

    const sourceKey = command.in_reply_to;
    if (sourceKey && seenSources.has(sourceKey)) {
      records.push({
        classification: 'duplicate',
        command,
        visible: null,
        receipt: receiptById.get(command.id) ?? null,
        event: event as LegacyLearningRecord['event'],
        update,
        reason: 'another state command already represents this learner source turn',
      });
      continue;
    }
    if (sourceKey) seenSources.add(sourceKey);

    const candidates = sourceKey
      ? visible
          .filter(
            (row) =>
              row.in_reply_to === sourceKey && !usedVisibleIds.has(row.id) && Math.abs(row.seq - command.seq) <= 4,
          )
          .sort((a, b) => {
            const aAfter = a.seq > command.seq ? 1 : 0;
            const bAfter = b.seq > command.seq ? 1 : 0;
            if (aAfter !== bAfter) return aAfter - bAfter;
            return Math.abs(a.seq - command.seq) - Math.abs(b.seq - command.seq);
          })
      : [];
    const paired = candidates[0] ?? null;
    if (paired) usedVisibleIds.add(paired.id);
    const receipt = receiptById.get(command.id) ?? null;
    let classification: LegacyLearningClassification;
    let reason: string;
    if (!paired) {
      classification = 'command_only';
      reason = 'no nearby visible tutor reply shares the learner source id';
    } else if (receipt?.status === 'delivered') {
      classification = 'committed';
      reason = 'visible reply and accepted state command are both observed';
    } else if (receipt?.status === 'cancelled') {
      classification = 'visible_state_rejected';
      reason = 'visible reply is observed and the state command has a terminal rejection';
    } else {
      classification = 'unsettled';
      reason = 'visible reply is observed but the state command has no terminal receipt';
    }
    records.push({
      classification,
      command,
      visible: paired,
      receipt,
      event: event as LegacyLearningRecord['event'],
      update,
      reason,
    });
  }

  for (const row of visible) {
    if (usedVisibleIds.has(row.id)) continue;
    records.push({
      classification: 'visible_without_command',
      command: null,
      visible: row,
      receipt: receiptById.get(row.id) ?? null,
      event: null,
      update: null,
      reason: 'substantive visible tutor reply has no nearby typed state command',
    });
  }
  return records.sort((a, b) => (a.command?.seq ?? a.visible?.seq ?? 0) - (b.command?.seq ?? b.visible?.seq ?? 0));
}
