import type { NeutralToolExecutionEndEvent } from '../../shared/providers/neutral-events.js';
import { capUtf8 } from '../../core/util/text.js';

const MAX_CALLS_PER_TURN = 200;
const INPUT_JSON_BYTE_CAP = 500;

export interface CollectedToolCall {
  tool: string;
  input: string | null;
  started_at: string;
}

export class TraceToolCalls {
  private calls: CollectedToolCall[] = [];
  private droppedOverCap = 0;

  record(event: Pick<NeutralToolExecutionEndEvent, 'toolName' | 'input' | 'startedAt'>): void {
    try {
      if (this.calls.length >= MAX_CALLS_PER_TURN) {
        this.droppedOverCap++;
        return;
      }
      let input: string | null = null;
      if (event.input !== undefined && event.input !== null) {
        input = capUtf8(JSON.stringify(event.input), INPUT_JSON_BYTE_CAP);
      }
      this.calls.push({ tool: event.toolName, input, started_at: event.startedAt });
    } catch {}
  }

  reset(): void {
    this.calls = [];
    this.droppedOverCap = 0;
  }

  drainJson(): string | null {
    if (this.calls.length === 0) return null;
    const ordered = this.calls
      .map((call, index) => ({ call, index }))
      .sort((a, b) => a.call.started_at.localeCompare(b.call.started_at) || a.index - b.index)
      .map(({ call }) => call);
    const out: Array<CollectedToolCall | { dropped_over_cap: number }> = ordered;
    if (this.droppedOverCap > 0) out.push({ dropped_over_cap: this.droppedOverCap });
    this.reset();
    return JSON.stringify(out);
  }
}
