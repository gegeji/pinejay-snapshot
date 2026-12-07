import type {
  SessionOutboundRow,
  SessionTurn,
  SessionTurnPage,
} from '../../shared/contracts/shared/session-detail-wire.js';

export const TURN_TEXT_LIMIT = 500;
const OUTBOUND_PER_TURN = 5;
const TOOLS_PER_TURN = 20;

export interface PanelTurnText {
  id: string;
  kind: string;
  timestamp: string;
  text: string;
  truncatedChars: number;
}

export interface PanelTurnSummary {
  number: number;
  mergedInto: string | null;
  inbound: PanelTurnText & { status: string; channelType: string | null };
  outbound: Array<PanelTurnText & { deliveryStatus: string | null }>;
  outboundOmitted: number;
  toolCalls: Array<{ name: string; status: 'success' | 'failure' | 'unknown' }>;
  toolCallCount: number;
  tracePartial: boolean;
  usage: {
    rows: number;
    tokensIn: number;
    tokensOut: number;
    costUsd: number | null;
    costEstimated: boolean;
  };
}

export interface PanelTurnPage {
  session: { id: string; agentGroupId: string } | null;
  totalTurns: number | null;
  turns: PanelTurnSummary[];
  hasMore: boolean;
  nextCursor: string | null;
  readErrors: Array<{ source: string; message: string }>;
}

function plainText(content: string): string {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object' && typeof (parsed as { text?: unknown }).text === 'string')
      return (parsed as { text: string }).text;
  } catch {
    return content;
  }
  return content;
}

function cut(content: string): { text: string; truncatedChars: number } {
  const text = plainText(content);
  return text.length > TURN_TEXT_LIMIT
    ? { text: text.slice(0, TURN_TEXT_LIMIT), truncatedChars: text.length - TURN_TEXT_LIMIT }
    : { text, truncatedChars: 0 };
}

function outbound(row: SessionOutboundRow): PanelTurnText & { deliveryStatus: string | null } {
  return {
    id: row.id,
    kind: row.kind,
    timestamp: row.timestamp,
    ...cut(row.content),
    deliveryStatus: row.delivery_status,
  };
}

function summarizeTurn(turn: SessionTurn): PanelTurnSummary {
  const calls = turn.trace.items.filter((item) => item.kind === 'tool_call' && item.tool);
  const replies = turn.outbound.filter((row) => row.kind !== 'usage_record');
  const costs = turn.usage.map((row) => row.costUsd).filter((cost): cost is number => cost !== null);
  return {
    number: turn.number,
    mergedInto: turn.mergedInto,
    inbound: {
      id: turn.inbound.id,
      kind: turn.inbound.kind,
      timestamp: turn.inbound.timestamp,
      status: turn.inbound.status,
      channelType: turn.inbound.channel_type,
      ...cut(turn.inbound.content),
    },
    outbound: replies.slice(0, OUTBOUND_PER_TURN).map(outbound),
    outboundOmitted: Math.max(0, replies.length - OUTBOUND_PER_TURN),
    toolCalls: calls
      .slice(0, TOOLS_PER_TURN)
      .map((item) => ({ name: item.tool!.name, status: item.tool!.status ?? 'unknown' })),
    toolCallCount: calls.length,
    tracePartial: turn.trace.partial || turn.trace.omittedItems > 0 || turn.trace.unavailable !== null,
    usage: {
      rows: turn.usage.length,
      tokensIn: turn.usage.reduce((sum, row) => sum + (row.tokensIn ?? 0), 0),
      tokensOut: turn.usage.reduce((sum, row) => sum + (row.tokensOut ?? 0), 0),
      costUsd: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) : null,
      costEstimated: turn.usage.some((row) => row.costEstimated),
    },
  };
}

export function summarizeTurnPage(page: SessionTurnPage<unknown, unknown>): PanelTurnPage {
  return {
    session: page.session,
    totalTurns: page.totalTurns,
    turns: page.turns.map((turn) => summarizeTurn(turn as SessionTurn)),
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
    readErrors: page.readErrors.map((error) => ({ source: error.source, message: error.message })),
  };
}
