import type { HostExtensionEvent } from './host-extension.js';
export interface DeliveryPolicySession {
  id: string;
  agent_group_id: string;
  messaging_group_id: string | null;
  thread_id: string | null;
  logical_channel_id?: string | null;
  status: 'active' | 'closed';
  container_status: 'running' | 'idle' | 'stopped';
  last_active: string | null;
  created_at: string;
  review_triggered_at?: string | null;
}

export interface DeliveryPolicyMessage {
  id: string;
  kind: string;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  in_reply_to: string | null;
  content: Record<string, unknown>;
}

/**
 * The host never reads this value. A policy uses it to carry prepared state
 * between its three ordered preparation stages and the completion call.
 */
export type DeliveryPolicyState = unknown;

export interface DeliveryPolicyStageInput {
  message: DeliveryPolicyMessage;
  session: DeliveryPolicySession;
  state: DeliveryPolicyState;
}

export interface DeliveryPolicyPresentation {
  textSplitting: 'default' | 'disabled' | 'enabled-with-final-controls';
}

/**
 * `continue` proceeds to the next host checkpoint. `skip` terminates channel
 * work but still reaches completeAttempt as accepted, or as captured when an
 * authorized inject-test needs a synthetic receipt. This lets an internal
 * action or an intentionally suppressed row receive one receipt.
 */
export type DeliveryPolicyStageResult =
  | {
      decision: 'continue';
      message: DeliveryPolicyMessage;
      state: DeliveryPolicyState;
      presentation?: DeliveryPolicyPresentation;
    }
  | {
      decision: 'skip';
      message: DeliveryPolicyMessage;
      state: DeliveryPolicyState;
      /**
       * A non-null value is an authoritative policy receipt. In particular,
       * stale suppression keeps `suppressed:stale-runtime-learning`; the host
       * must not replace it with an inject-test id or emit capture success.
       */
      platformMessageId: string | null;
      visible: boolean;
      /**
       * `bypass` never consults inject-test capture. With `use`, the host may
       * synthesize `inject-test:<token>` only when platformMessageId is null;
       * otherwise it preserves the policy-owned receipt above.
       */
      capture: 'use' | 'bypass';
    };

export type DeliveryAttemptOutcome = 'accepted' | 'captured' | 'retrying' | 'permanent-cancelled';

export interface DeliveryPolicyFollowUp {
  kind: string;
  content: Record<string, unknown>;
}

export interface DeliveryAttemptCompletion {
  outcome: DeliveryAttemptOutcome;
  firstPlatformMessageId: string | null;
  finalPlatformMessageId: string | null;
  error?: unknown;
  errorSummary?: string;
  /**
   * Mark the outbound row delivered. The host implementation rejects a second
   * invocation for the same attempt and rejects every call from retrying or
   * permanently-cancelled attempts. Policies must call it at most once, and
   * only after an accepted channel send or an authorized internal capture.
   */
  markDeliveredOnce(platformMessageId: string | null): Promise<void>;
  sendFollowUp(message: DeliveryPolicyFollowUp): Promise<string | null>;
}

export interface DeliveryPolicyCompletionInput {
  message: DeliveryPolicyMessage;
  session: DeliveryPolicySession;
  state: DeliveryPolicyState;
  attempt: DeliveryAttemptCompletion;
}

export interface DeliveryPolicy {
  componentId: string;
  cancelBeforeAttempt?(messageId: string, session: DeliveryPolicySession): string | null;
  afterContentParsed(input: DeliveryPolicyStageInput): Promise<DeliveryPolicyStageResult>;
  afterDestinationAuthorized(input: DeliveryPolicyStageInput): Promise<DeliveryPolicyStageResult>;
  beforeChannelSend(input: DeliveryPolicyStageInput): Promise<DeliveryPolicyStageResult>;
  completeAttempt(input: DeliveryPolicyCompletionInput): Promise<void>;
}

export interface DeliveryPolicyDependencies {
  recordRuntimeEvent(event: HostExtensionEvent): unknown;
}
