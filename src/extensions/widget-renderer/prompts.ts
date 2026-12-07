import type Database from 'better-sqlite3';

import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { getLatestWidgetPromptRequest, getWidget, recordWidgetPromptRequest } from './db.js';

export interface WidgetPromptStatus {
  status: 'idle' | 'pending';
  requestedAt: string | null;
}

export interface WidgetPromptHost {
  readonly agent: Pick<HostExtensionCapabilities['agent'], 'notify'>;
  readonly sessions: {
    readonly query: Pick<HostExtensionCapabilities['sessions']['query'], 'latestSenderUserId' | 'inboundStatus'>;
  };
  readonly newMessageId: () => string;
  readonly now: () => Date;
}

export interface WidgetPrompts {
  route(input: { widgetId: string; sessionId: string; text: string }): Promise<boolean>;
  status(input: { widgetId: string; sessionId: string }): Promise<WidgetPromptStatus>;
}

export function createWidgetPrompts(db: Database.Database, host: WidgetPromptHost): WidgetPrompts {
  return {
    async route({ widgetId, sessionId, text }) {
      const widget = getWidget(db, widgetId);
      if (!widget) return false;
      const agentGroupId = widget.createdByAgentGroup;
      const messageId = host.newMessageId();
      try {
        await host.agent.notify(agentGroupId, sessionId, {
          id: messageId,
          kind: 'chat',
          content: JSON.stringify({
            userId: host.sessions.query.latestSenderUserId(agentGroupId, sessionId),
            text,
            sourceKind: 'widget_prompt',
            widgetId,
          }),
          route: { channelType: 'widget', platformId: null, threadId: null },
        });
      } catch {
        return false;
      }
      recordWidgetPromptRequest(db, {
        messageId,
        widgetId,
        agentGroupId,
        sessionId,
        requestedAt: host.now().toISOString(),
      });
      return true;
    },

    async status({ widgetId }) {
      const request = getLatestWidgetPromptRequest(db, widgetId);
      if (!request) return { status: 'idle', requestedAt: null };
      const [state] = host.sessions.query.inboundStatus(request.agentGroupId, request.sessionId, [request.messageId]);
      const pending = state?.status === 'pending' || state?.status === 'processing';
      return { status: pending ? 'pending' : 'idle', requestedAt: request.requestedAt };
    },
  };
}
