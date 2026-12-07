import { newId } from '@shared/ids.js';

import type { AgentProvider, QueryInput } from '../shared/providers/types.js';
import { commandReplyRouting } from './command-reply-routing.js';
import type { ContinuationState } from './continuation-state.js';
import { clearContainerToolInFlight, setContainerToolInFlight, touchHeartbeat } from './db/connection.js';
import type { MessageInRow } from './db/messages-in.js';
import { writeMessageOut } from './db/messages-out.js';
import { isClearCommand, isCompactCommand, type RoutingContext } from './formatter.js';

function log(msg: string): void {
  console.error(`[poll-loop] ${msg}`);
}

export interface LoopCommandConfig {
  provider: AgentProvider;
  cwd: string;
  systemContext?: QueryInput['systemContext'];
}

const COMPACT_WATCHDOG_MS = 30 * 60_000;

export async function runLoopCommand(
  msg: MessageInRow,
  routing: RoutingContext,
  config: LoopCommandConfig,
  continuationState: ContinuationState,
): Promise<boolean> {
  if (msg.kind !== 'chat' && msg.kind !== 'chat-sdk') return false;
  let content: Record<string, unknown>;
  if (isClearCommand(msg)) {
    log('Clearing session (resetting continuation)');
    continuationState.clearForCommand();
    content = { text: 'Session cleared.', sessionReset: true };
  } else if (config.provider.compactContinuation && isCompactCommand(msg)) {
    content = { text: await compact(config, continuationState) };
  } else {
    return false;
  }
  const replyRouting = commandReplyRouting(msg, routing);
  writeMessageOut({
    id: newId('msg'),
    in_reply_to: replyRouting.inReplyTo,
    kind: 'chat',
    platform_id: replyRouting.platformId,
    channel_type: replyRouting.channelType,
    thread_id: replyRouting.threadId,
    content: JSON.stringify(content),
  });
  return true;
}

async function compact(config: LoopCommandConfig, continuationState: ContinuationState): Promise<string> {
  const continuation = continuationState.current;
  if (!continuation) return 'Nothing to compact yet.';
  log('Compacting session');
  setContainerToolInFlight('compact', COMPACT_WATCHDOG_MS);
  try {
    const result = await config.provider.compactContinuation!({
      continuation,
      cwd: config.cwd,
      systemContext: config.systemContext,
      onActivity: touchHeartbeat,
    });
    continuationState.adoptFromCompaction(result.continuation);
    log(`Compacted session ${continuation} into ${result.continuation}`);
    return 'Context compacted.';
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log(`Compaction failed, keeping session ${continuation}: ${detail}`);
    return `Compaction failed, the conversation continues unchanged: ${detail.slice(0, 300)}`;
  } finally {
    clearContainerToolInFlight();
  }
}
