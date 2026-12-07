import { makeOutboxBaseline, type OutboxBaseline } from './baseline-outbox.js';
import { makeMcpCallBaseline, type McpCallBaseline } from './baseline-mcp.js';
import { makeFileChangeBaseline, type FileChangeBaseline } from './baseline-files.js';
import { getMaxOutboundSeq, getOutboundArtifactEntriesSince } from '../db/messages-out.js';

export interface TaskOutcomeEvent {
  taskId: string;
  seriesId: string | null;
  sessionId: string;
  agentGroupId: string;
  artifacts: Array<{
    type: 'file_changed' | 'mcp_tool_call' | 'message_sent' | 'external_call' | 'no_change';
    target: string;
    detail: string;
  }>;
  empty: boolean;
  durationMs: number;
}

export interface OutcomeTracker {
  recordOutboxWrite: OutboxBaseline['record'];
  recordMcpToolCall: McpCallBaseline['record'];
  finalize: () => Promise<void>;
}

export interface StartOutcomeTrackingArgs {
  taskId: string;
  seriesId: string | null;
  sessionId: string;
  agentGroupId: string;
  workspaceRoot: string;
  ignorePaths: string[];
  emit: (e: TaskOutcomeEvent) => void | Promise<void>;
}

export async function startOutcomeTracking(args: StartOutcomeTrackingArgs): Promise<OutcomeTracker> {
  const startedAt = Date.now();
  const outboxStartSeq = getMaxOutboundSeq();
  const outbox = makeOutboxBaseline();
  const mcpCalls = makeMcpCallBaseline();
  const files: FileChangeBaseline = await makeFileChangeBaseline({
    root: args.workspaceRoot,
    ignore: args.ignorePaths,
  });
  let finalized = false;

  return {
    recordOutboxWrite: outbox.record,
    recordMcpToolCall: mcpCalls.record,
    async finalize() {
      if (finalized) return;
      finalized = true;
      const artifacts = [
        ...outbox.toArtifacts(getOutboundArtifactEntriesSince(outboxStartSeq)),
        ...mcpCalls.toArtifacts(),
        ...(await files.toArtifacts()),
      ];
      await args.emit({
        taskId: args.taskId,
        seriesId: args.seriesId,
        sessionId: args.sessionId,
        agentGroupId: args.agentGroupId,
        artifacts,
        empty: artifacts.length === 0,
        durationMs: Date.now() - startedAt,
      });
    },
  };
}
