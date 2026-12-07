export interface AgentGroup {
  id: string;
  name: string;
  folder: string;
  created_at: string;
  review_fork_enabled?: number;
  curator_enabled?: number;
  curator_cron?: string;
  curator_drop_age_days?: number;
  skill_usage_retention_days?: number;
  last_curator_fired_at?: string | null;
  agently_mail_enabled?: number;
  archived_at?: string | null;
}

export type UnknownSenderPolicy = 'strict' | 'request_approval' | 'public';

export interface MessagingGroup {
  id: string;
  channel_type: string;
  platform_id: string;
  name: string | null;
  is_group: number;
  unknown_sender_policy: UnknownSenderPolicy;
  denied_at?: string | null;
  disabled_at?: string | null;
  created_at: string;
}

export interface User {
  id: string;
  kind: string;
  display_name: string | null;
  created_at: string;
}

export type UserRoleKind = 'owner' | 'admin';

export interface UserRole {
  user_id: string;
  role: UserRoleKind;
  agent_group_id: string | null;
  granted_by: string | null;
  granted_at: string;
}

export interface AgentGroupMember {
  user_id: string;
  agent_group_id: string;
  added_by: string | null;
  added_at: string;
}

export interface UserDm {
  user_id: string;
  channel_type: string;
  messaging_group_id: string;
  resolved_at: string;
}

export type EngageMode = 'pattern' | 'mention' | 'mention-sticky';
export type SenderScope = 'all' | 'known';
export type IgnoredMessagePolicy = 'drop' | 'accumulate';

export interface MessagingGroupAgent {
  id: string;
  messaging_group_id: string;
  agent_group_id: string;
  engage_mode: EngageMode;
  engage_pattern: string | null;
  sender_scope: SenderScope;
  ignored_message_policy: IgnoredMessagePolicy;
  session_mode: 'shared' | 'per-thread' | 'agent-shared';
  priority: number;
  created_at: string;
}

export type LogicalChannelKind = 'front' | 'system';
export type LogicalChannelBindingRole = 'primary' | 'secondary';

export interface LogicalChannel {
  id: string;
  name: string;
  kind: LogicalChannelKind;
  agent_group_id: string;
  created_at: string;
}

export interface LogicalChannelBinding {
  id: string;
  logical_channel_id: string;
  channel_type: string;
  platform_id: string;
  thread_id: string | null;
  role: LogicalChannelBindingRole;
  created_at: string;
}

export interface Session {
  id: string;
  agent_group_id: string;
  messaging_group_id: string | null;
  thread_id: string | null;
  logical_channel_id?: string | null;
  runtime_route_id?: string | null;
  status: 'active' | 'closed';
  container_status: 'running' | 'idle' | 'stopped';
  last_active: string | null;
  created_at: string;
  review_triggered_at?: string | null;
  review_last_seq?: number | null;
  review_analyzed_seq?: number | null;
  review_applied_seq?: number | null;
}

export interface PendingQuestion {
  question_id: string;
  session_id: string;
  message_out_id: string;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  title: string;
  options: NormalizedOption[];
  created_at: string;
}

export interface PendingApproval {
  approval_id: string;
  session_id: string | null;
  request_id: string;
  action: string;
  payload: string;
  created_at: string;
  agent_group_id: string | null;
  channel_type: string | null;
  platform_id: string | null;
  platform_message_id: string | null;
  expires_at: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  title: string;
  question: string;
  options_json: string;
}

export type AuditActorKind = 'user' | 'agent' | 'host' | 'system';
export type AuditStatus = 'requested' | 'succeeded' | 'failed' | 'rejected' | 'partial';
export type AuditRedactionLevel = 'standard' | 'sensitive' | 'secret-redacted';

export interface AuditEvent {
  id: string;
  timestamp: string;
  actor_kind: AuditActorKind;
  actor_id: string;
  actor_display: string | null;
  action: string;
  status: AuditStatus;
  target_kind: string;
  target_id: string | null;
  target_path: string | null;
  target_label: string | null;
  operation_id: string | null;
  causation_id: string | null;
  session_id: string | null;
  agent_group_id: string | null;
  messaging_group_id: string | null;
  user_id: string | null;
  summary: string | null;
  before_diff: string | null;
  after_diff: string | null;
  before_hash: string | null;
  after_hash: string | null;
  artifact_path: string | null;
  metadata_json: string;
  redaction_level: AuditRedactionLevel;
  created_at: string;
}

export interface AgentDestination {
  agent_group_id: string;
  local_name: string;
  target_type: 'channel' | 'agent';
  target_id: string;
  created_at: string;
}

export interface ContainerBearerIdentity {
  agentGroupId: string;
  sessionId: string;
  runtimeRoute?: ContainerRuntimeRouteIdentity;
}

export interface ContainerRuntimeRouteIdentity {
  runtime: string;
  model: string;
  authMode: 'oauth' | 'api-key';
}

export interface BrowserGatewayForegroundGrant {
  token: string;
  agent_group_id: string;
  session_id: string | null;
  site: string;
  command: string;
  args_json: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed';
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

export interface PrefetchedContent {
  url: string;
  title?: string;
  content: string;
  source: 'jina' | 'wechat_ua' | 'x_browser';
}

export interface NormalizedOption {
  label: string;
  selectedLabel: string;
  value: string;
}
