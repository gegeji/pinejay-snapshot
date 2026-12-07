export { initDb, initTestDb, getDb, closeDb } from './connection.js';
export { runMigrations } from './migrations/index.js';
export {
  createAgentGroup,
  getAgentGroup,
  getAgentGroupByFolder,
  getAllAgentGroups,
  updateAgentGroup,
  deleteAgentGroup,
  setAgentGroupArchived,
} from './agent-groups.js';
export {
  createMessagingGroup,
  getMessagingGroup,
  getMessagingGroupByPlatform,
  getAllMessagingGroups,
  getMessagingGroupsByChannel,
  updateMessagingGroup,
  deleteMessagingGroup,
  createMessagingGroupAgent,
  ensureAgentDestinationForWiring,
  getMessagingGroupAgents,
  getMessagingGroupAgent,
  getMessagingGroupAgentByPair,
  updateMessagingGroupAgent,
  deleteMessagingGroupAgent,
} from './messaging-groups.js';
export {
  createLogicalChannel,
  upsertLogicalChannel,
  getLogicalChannel,
  getAllLogicalChannels,
  createLogicalChannelBinding,
  upsertLogicalChannelBinding,
  getLogicalChannelBinding,
  getPrimaryLogicalChannelBinding,
  hasLogicalChannelBindingsForEndpoint,
  getLogicalChannelForBinding,
} from './logical-channels.js';
export {
  createSession,
  getSession,
  findSession,
  findSessionForLogicalChannel,
  findSessionByAgentGroup,
  getSessionsByAgentGroup,
  getActiveSessions,
  getRunningSessions,
  updateSessionOrigin,
  updateSession,
  deleteSession,
  createPendingQuestion,
  getPendingQuestion,
  deletePendingQuestion,
  createPendingApproval,
  getPendingApproval,
  updatePendingApprovalStatus,
  deletePendingApproval,
  getPendingApprovalsByAction,
} from './sessions.js';
export { recordAuditEvent, runAuditedOperation, getAuditEvents, getAuditEventsForTarget } from './audit-events.js';
export type { RecordAuditEventInput, AuditEventQuery } from './audit-events.js';
export { getSpawnPauseState, isSpawnPaused, setSpawnPause } from './spawn-pause.js';
export type { SpawnPauseState } from './spawn-pause.js';
