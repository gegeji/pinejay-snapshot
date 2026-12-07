import type * as Wire from '../../src/shared/contracts/shared/runtime-board-wire';
import type { EventView } from './types-events';
import type { Compat } from './lib/wire-compat';

export type {
  Edge,
  EdgeEntityKind,
  EdgeRelation,
  RuntimeBoardUsage,
  SessionCurrentToolView,
  SessionHealthCounts,
  SessionHealthStatus,
  SessionHeartbeatView,
  UsageByActor,
  UsageRollup,
} from '../../src/shared/contracts/shared/runtime-board-wire';

export type SessionView = Compat<
  Wire.SessionView,
  | 'displayName'
  | 'sessionName'
  | 'topicName'
  | 'channelType'
  | 'containerStatus'
  | 'lastActive'
  | 'healthStatus'
  | 'health'
  | 'lastError'
>;

export type AgentGroupView = Compat<Wire.AgentGroupView, 'archived'>;

export type TaskView = Compat<Wire.TaskView, 'lastError'>;

export type RuntimeBoardSummaryV2 = Wire.RuntimeBoardSummary;
export type SnapshotReadError = Wire.ReadError;

export type RuntimeBoardSnapshotV2 = Omit<Wire.RuntimeBoardSnapshotV2, 'entities' | 'events'> & {
  entities: { agentGroups: AgentGroupView[]; sessions: SessionView[]; tasks: TaskView[] };
  events: EventView[];
};

export type RuntimeBoardShellSnapshot = Omit<Wire.RuntimeBoardShellSnapshot, 'entities'> & {
  entities: { agentGroups: AgentGroupView[]; sessions: SessionView[] };
};
