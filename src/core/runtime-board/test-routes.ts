import { getDb } from '../../shared/db/connection.js';
import { ALL_KINDS } from '../../shared/contracts/shared/runtime-event-kinds.js';
import {
  noteRuntimeEventsWritten,
  recordRuntimeEvent,
  type RecordRuntimeEventInput,
} from '../../shared/db/runtime-events.js';
import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import { createSession, getSession } from '../../shared/db/sessions.js';
import { materializeNewGroupRuntime } from '../../shared/groups-host/group-provision.js';
import type { RuntimeChannel } from '../../shared/groups-host/runtime-routes.js';
import { insertUsageTurn } from '../../shared/db/usage-turns.js';
import { inboundDbPath, initSessionFolder, outboundDbPath, sessionDir } from '../session/session-manager.js';

const RUNTIME_EVENT_SEVERITIES = [
  'info',
  'warn',
  'error',
  'critical',
] as const satisfies readonly import('../../shared/contracts/shared/runtime-event-kinds.js').RuntimeEventSeverity[];

const ALL_KINDS_SET: ReadonlySet<string> = new Set(ALL_KINDS);

export function isTestRoutesEnabled(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.NANOCLAW_TEST_ROUTES === '1';
}

export interface TestRouteHandlers {
  injectEvent(input: RecordRuntimeEventInput): { id: string };
  clearEvents(): Promise<{ deleted: number }>;
  seedGroup(input: SeedGroupInput): { agentGroupId: string };
  seedLongSession(input: SeedLongSessionInput): SeededLongSession;
}

export interface SeedLongSessionInput {
  sessionId: string;
  agentGroupId: string;
  turns: number;
}

export interface SeededLongSession {
  sessionId: string;
  inboundPath: string;
  outboundPath: string;
  sessionDir: string;
}

const SYNTHETIC_SESSION_START = '2026-10-01T08:00:00.000Z';

export interface SeedGroupInput {
  id: string;
  name: string;
  folder: string;
  channel?: RuntimeChannel;
  model?: string;
  effort?: string;
}

export function registerTestRoutes(): TestRouteHandlers {
  return {
    injectEvent(input) {
      const kind = (input.detail as { kind?: string }).kind;
      if (!kind || !ALL_KINDS_SET.has(kind)) {
        throw new Error(`unknown runtime event kind: ${String(kind)}`);
      }
      if (!(RUNTIME_EVENT_SEVERITIES as readonly string[]).includes(input.severity)) {
        throw new Error(`invalid severity: ${input.severity}`);
      }
      const id = recordRuntimeEvent(input);
      return { id };
    },

    async clearEvents() {
      const res = getDb().prepare('DELETE FROM runtime_events').run();
      noteRuntimeEventsWritten();
      return { deleted: Number(res.changes ?? 0) };
    },

    seedGroup(input) {
      if (typeof input?.id !== 'string' || !/^[a-z0-9_-]+$/.test(input.id)) {
        throw new Error('seed group id is invalid');
      }
      if (getAgentGroup(input.id)) throw new Error(`group already seeded: ${input.id}`);
      createAgentGroup({
        id: input.id,
        name: input.name,
        folder: input.folder,
        created_at: new Date().toISOString(),
      });
      materializeNewGroupRuntime(input.id, {
        channel: input.channel ?? 'codex-oauth',
        model: input.model ?? 'gpt-5.6-terra',
        ...(input.effort ? { effort: input.effort } : {}),
      });
      return { agentGroupId: input.id };
    },

    seedLongSession(input) {
      const idPattern = /^[a-z0-9_-]+$/;
      if (typeof input?.sessionId !== 'string' || !idPattern.test(input.sessionId)) {
        throw new Error('seed session id is invalid');
      }
      if (typeof input.agentGroupId !== 'string' || !idPattern.test(input.agentGroupId)) {
        throw new Error('seed group id is invalid');
      }
      const turns = Number(input.turns);
      if (!Number.isInteger(turns) || turns < 1 || turns > 200) throw new Error('turns must be 1-200');
      if (getSession(input.sessionId)) throw new Error(`session already seeded: ${input.sessionId}`);
      const now = new Date().toISOString();
      if (!getAgentGroup(input.agentGroupId)) {
        createAgentGroup({
          id: input.agentGroupId,
          name: `Synthetic ${input.agentGroupId}`,
          folder: input.agentGroupId,
          created_at: now,
        });
        materializeNewGroupRuntime(input.agentGroupId, { channel: 'codex-oauth', model: 'synthetic-codex-model' });
      }
      createSession({
        id: input.sessionId,
        agent_group_id: input.agentGroupId,
        messaging_group_id: null,
        thread_id: null,
        status: 'active',
        container_status: 'stopped',
        last_active: now,
        created_at: now,
      });
      initSessionFolder(input.agentGroupId, input.sessionId);
      const start = Date.parse(SYNTHETIC_SESSION_START);
      for (let index = 0; index < turns; index += 1) {
        const tokensIn = 40_000 + index * 100;
        insertUsageTurn({
          usage_uuid: `synthetic-usage-${input.sessionId}-${index}`,
          created_at: new Date(start + index * 600_000 + 240_000).toISOString(),
          agent_group_id: input.agentGroupId,
          session_id: input.sessionId,
          turn_id: `synthetic-host-turn-${index}`,
          kind: 'chat',
          channel: 'web',
          provider: 'codex',
          model_id: 'synthetic-codex-model',
          tokens_in: tokensIn,
          tokens_out: 1_200,
          cache_read_tokens: 32_000,
          cache_write_tokens: null,
          cost_usd: 0.062,
          cost_estimated: 1,
          usage_json: JSON.stringify({
            provider: 'codex',
            breakdown: [
              { key: 'input_tokens', label: 'Input', value: tokensIn },
              { key: 'cached_input_tokens', label: 'Cached input', value: 32_000 },
              { key: 'output_tokens', label: 'Output', value: 1_200 },
              { key: 'reasoning_output_tokens', label: 'Reasoning', value: 400 },
            ],
          }),
        });
      }
      return {
        sessionId: input.sessionId,
        inboundPath: inboundDbPath(input.agentGroupId, input.sessionId),
        outboundPath: outboundDbPath(input.agentGroupId, input.sessionId),
        sessionDir: sessionDir(input.agentGroupId, input.sessionId),
      };
    },
  };
}
