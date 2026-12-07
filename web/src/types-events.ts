import type * as Wire from '../../src/shared/contracts/shared/runtime-board-wire';
import type { MessageRef } from '../../src/shared/i18n/messages';
import type { Compat } from './lib/wire-compat';

export type {
  EventView,
  IssueAgentGroupCount,
  IssueOutcomeLink,
  IssueState,
} from '../../src/shared/contracts/shared/runtime-board-wire';

export type EventsResponse = Compat<Wire.EventsResponse, 'nextBeforeId'>;

export type IssueStageView = Wire.IssueStageView<MessageRef>;
export type IssueEvidenceView = Wire.IssueEvidenceView<MessageRef>;
export type IssueGroupView = Wire.IssueGroupView<MessageRef>;

export type IssuesResponse = Compat<Wire.IssuesResponse<MessageRef>, 'resolvedIssueKey'>;
