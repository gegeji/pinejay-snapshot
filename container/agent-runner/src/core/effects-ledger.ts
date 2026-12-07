import type { NeutralAgentEventType, NeutralEventObserver } from '../shared/agent-hooks.js';
import { beginToolEffect, sealInterruptedToolEffects, settleToolEffect } from './db/effects.js';
import type { MessageInRow } from './db/messages-in.js';
import { writeStructuredError } from './structured-events.js';

type OwnedObserver = NeutralEventObserver & { owner: string; type: NeutralAgentEventType };

export function effectAnchorOf(batch: readonly MessageInRow[]): string | null {
  return (batch.find((m) => m.trigger === 1) ?? batch[0])?.id ?? null;
}

export function toolEffectObservers(turn: { turnId: string | null; messageId: string | null }): OwnedObserver[] {
  const open = new Map<string, string>();
  let ordinal = 0;
  return [
    {
      owner: 'effects',
      name: 'tool-intent',
      type: 'tool_execution_start',
      handle: (event) => {
        if (event.type !== 'tool_execution_start') return;
        const id = beginToolEffect({
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          turnId: turn.turnId,
          messageId: turn.messageId,
          ordinal: ordinal++,
          input: event.input,
          at: event.at,
        });
        if (id) open.set(event.toolCallId, id);
      },
    },
    {
      owner: 'effects',
      name: 'tool-outcome',
      type: 'tool_execution_end',
      handle: (event) => {
        if (event.type !== 'tool_execution_end') return;
        const id = open.get(event.toolCallId);
        if (!id) return;
        open.delete(event.toolCallId);
        settleToolEffect(id, event.status === 'success' ? 'finished' : 'failed', event.at);
      },
    },
  ];
}

export function sealInterruptedToolCalls(now: Date = new Date()): number {
  const sealed = sealInterruptedToolEffects(now.toISOString());
  for (const effect of sealed) {
    writeStructuredError({
      severity: 'warn',
      summary: `Tool call outcome unknown after the container ended: ${effect.name}`,
      detail: {
        kind: 'agent.tool-outcome-unknown',
        effectId: effect.id,
        toolName: effect.name,
        messageId: effect.messageId,
        startedAt: effect.startedAt,
      },
    });
  }
  return sealed.length;
}
