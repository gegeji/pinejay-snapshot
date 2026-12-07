import type { MessageRef } from '../../shared/i18n/messages.js';
import type * as Wire from '../../shared/contracts/shared/runtime-board-wire.js';

export type {
  AgentGroupView,
  Edge,
  EdgeEntityKind,
  EdgeRelation,
  EventView,
  IssueAgentGroupCount,
  IssueOutcomeLink,
  IssueState,
  ReadError,
  RuntimeBoardShellSnapshot,
  RuntimeBoardSnapshotV2,
  RuntimeBoardSummary,
  RuntimeBoardUsage,
  RuntimeLane,
  SessionHealthCounts,
  SessionHealthStatus,
  SessionView,
  ShellTaskRef,
  TaskView,
  UsageByActor,
  UsageRollup,
} from '../../shared/contracts/shared/runtime-board-wire.js';

export type IssueStageView = Wire.IssueStageView<MessageRef>;
export type IssueEvidenceView = Wire.IssueEvidenceView<MessageRef>;
export type IssueGroupView = Wire.IssueGroupView<MessageRef>;
export type IssuesResponse = Wire.IssuesResponse<MessageRef>;
