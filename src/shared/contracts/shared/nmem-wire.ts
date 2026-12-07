export interface NmemWebServiceState {
  online: boolean;
  degraded: boolean;
  checkedAt: string;
}

export interface NmemWebPage {
  nextCursor: string | null;
  total: number | null;
  hasMore: boolean;
  truncated?: boolean;
}

export interface NmemWebResponse<T, F = unknown> {
  ok: boolean;
  data?: T;
  page?: NmemWebPage;
  service: NmemWebServiceState;
  error?: { code: string; message: string; retryable: boolean; failure?: F };
}

export interface NmemMemoryView {
  id: string;
  title: string;
  content: string;
  source: string | null;
  state: string;
  importance: number | null;
  confidence: number | null;
  labels: string[];
  unitType: string | null;
  spaceId: string | null;
  sourceThread: Record<string, unknown> | null;
  createdAt: string | null;
  updatedAt: string | null;
  eventTime: string | null;
  metadata: Record<string, unknown>;
  similarityScore?: number | null;
  relevanceReason?: string | null;
}

export interface NmemEvolvesEdgeView {
  direction: 'upstream' | 'downstream';
  relation: string;
  counterpartId: string;
  counterpartTitle: string;
  counterpartExcerpt: string;
  confidence: number | null;
  detectedBy: string | null;
  reviewed: boolean;
  reason: string | null;
  createdAt: string | null;
}

export interface NmemEvolvesView {
  edges: NmemEvolvesEdgeView[];
  total: number | null;
  truncated: boolean;
}

export interface NmemThreadMessageView {
  id: string;
  role: string;
  content: string;
  excerpted: boolean;
  timestamp: string | null;
  orderIndex: number | null;
}

export interface NmemThreadView {
  id: string;
  title: string;
  summary: string | null;
  source: string | null;
  spaceId: string | null;
  project: string | null;
  workspace: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  messages: NmemThreadMessageView[];
  totalMessages: number | null;
  truncated: boolean;
}

export type NmemScopeType = 'default' | 'logical_channel' | 'messaging_group';
export type NmemMode = 'inherit' | 'enabled' | 'disabled';
export type NmemCapabilityMode = 'inherit' | 'observe' | 'contribute' | 'curate' | 'admin';
export type NmemCapability = Exclude<NmemCapabilityMode, 'inherit'>;

export interface NmemScopeSetting {
  scope_type: NmemScopeType;
  scope_id: string;
  export_mode: NmemMode;
  working_memory_mode: NmemMode;
  write_mode: NmemMode;
  capability_mode: NmemCapabilityMode;
  space: string | null;
  created_at: string;
  updated_at: string;
}

export interface NmemPolicy {
  exportEnabled: boolean;
  workingMemoryEnabled: boolean;
  writeEnabled: boolean;
  capability: NmemCapability;
  space: string | null;
  chronicleSurface: boolean;
}

export type NmemPolicySource =
  | 'system:chronicle'
  | 'system:tool-access'
  | 'built_in'
  | `default:${string}`
  | `logical_channel:${string}`
  | `messaging_group:${string}`;

export interface NmemPolicyResolution {
  policy: NmemPolicy;
  sources: {
    export: NmemPolicySource;
    workingMemory: NmemPolicySource;
    capability: NmemPolicySource;
    space: NmemPolicySource;
  };
}

export interface NmemPolicyBindingView {
  sessionId: string;
  agentGroupId: string;
  agentName: string;
  logicalChannelId: string | null;
  logicalChannelName: string | null;
  messagingGroupId: string | null;
  messagingGroupName: string | null;
  provider: string;
  containerStatus: string;
  effective: NmemPolicy;
  sources: NmemPolicyResolution['sources'];
  tools: {
    mcpAttached: boolean;
    mcp: string[];
    builtIn: string[];
    enforcement: 'hard_allowlist' | 'provider_advisory' | 'unsupported';
    runningTurnMayBeStale: boolean;
  };
}

export interface NmemPolicyView {
  settings: NmemScopeSetting[];
  logicalChannels: Array<{ id: string; name: string }>;
  messagingGroups: Array<{ id: string; name: string; channelType: string }>;
  bindings: NmemPolicyBindingView[];
}
