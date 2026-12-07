import type { ProviderEvent } from '../shared/providers/types.js';
import type { MessageInRow } from './db/messages-in.js';
import type { RoutingContext } from './formatter.js';

export class TurnContext {
  readonly routing: RoutingContext;

  readonly outboundSeqAtTurnStart: number;

  private contributorRows: MessageInRow[];

  private _firstOutboundId: string | null = null;

  private _lastErrorEvent: Extract<ProviderEvent, { type: 'error' }> | null = null;
  private _failureNoticeSent = false;

  constructor(routing: RoutingContext, initialBatchMessages: MessageInRow[], outboundSeqAtTurnStart: number) {
    this.routing = routing;
    this.contributorRows = [...initialBatchMessages];
    this.outboundSeqAtTurnStart = outboundSeqAtTurnStart;
  }

  get contributors(): MessageInRow[] {
    return this.contributorRows;
  }

  get firstOutboundId(): string | null {
    return this._firstOutboundId;
  }

  setFirstOutboundIdIfUnset(id: string | null | undefined): void {
    if (!this._firstOutboundId && id) this._firstOutboundId = id;
  }

  get lastErrorEvent(): Extract<ProviderEvent, { type: 'error' }> | null {
    return this._lastErrorEvent;
  }

  setLastErrorEvent(event: Extract<ProviderEvent, { type: 'error' }>): void {
    this._lastErrorEvent = event;
  }

  get failureNoticeSent(): boolean {
    return this._failureNoticeSent;
  }

  markFailureNoticeSent(): void {
    this._failureNoticeSent = true;
  }
}
