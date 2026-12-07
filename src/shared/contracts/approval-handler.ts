export interface ApprovalHandlerSession {
  id: string;
  agent_group_id: string;
  messaging_group_id: string | null;
  thread_id: string | null;
  logical_channel_id?: string | null;
}

export interface ApprovalHandlerContext {
  session: ApprovalHandlerSession;
  payload: Record<string, unknown>;
  selectedOption?: string;
  userId: string;
  notify: (text: string) => void;
}

export interface ApprovalHandlerResult {
  wake?: boolean;
  auditStatus?: 'succeeded' | 'failed' | 'rejected';
  auditSummary?: string;
}

export type ApprovalHandler = (ctx: ApprovalHandlerContext) => Promise<void | ApprovalHandlerResult>;

/**
 * One action a component answers for.
 *
 * `handledValues` lists the option values this action accepts. Absent means the
 * historical default, `['approve']` — kept explicit in the composition rather
 * than defaulted at read time so the published set states what it accepts
 * instead of leaving readers to infer it from a missing key.
 */
export interface ApprovalActionDefinition {
  action: string;
  handle: ApprovalHandler;
  handledValues?: readonly string[];
}

/**
 * A component's approval actions, as ordinary exported data.
 *
 * Nothing registers itself. The composition file is the complete list of who
 * answers for which action, so a duplicate is a startup failure instead of a
 * silent overwrite — the old registry logged a warning and let the last writer
 * win, which means an accidental duplicate changed behaviour and left only a
 * log line behind.
 */
export interface ApprovalActionContribution {
  componentId: string;
  actions: readonly ApprovalActionDefinition[];
}
