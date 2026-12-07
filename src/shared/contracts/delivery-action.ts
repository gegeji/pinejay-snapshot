import type { ReplayDeclaration } from './shared/hook-categories.js';

export interface DeliveryActionSession {
  id: string;
  agent_group_id: string;
  messaging_group_id: string | null;
  thread_id: string | null;
  logical_channel_id?: string | null;
}

export interface DeliveryActionContext {
  messageId: string;
  locale?: 'zh-CN' | 'en' | 'zh-HK' | 'ja';
}

export type DeliveryActionHandler = (
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  context: DeliveryActionContext,
) => Promise<void>;

export interface DeliveryActionDefinition {
  action: string;
  handler: DeliveryActionHandler;
  /**
   * Whether the action may run again after a crash between running and
   * recording its receipt. Absent means `never`: the recovery stage records
   * an intent before running it and never re-runs an open intent.
   */
  replay?: ReplayDeclaration;
}

export interface DeliveryActionContribution {
  componentId: string;
  actions: readonly DeliveryActionDefinition[];
}
