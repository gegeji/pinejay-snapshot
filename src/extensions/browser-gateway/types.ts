export type BrowserGatewayTool = 'opencli' | 'autocli' | 'auto';
export type BrowserGatewayRiskLevel = 'public_read' | 'login_read' | 'browser_read';
export type BrowserGatewayRedactionProfile = 'default' | 'network_shape_only' | 'notebooklm_text' | 'twitter_read';

export type BrowserGatewayErrorCode =
  | 'AUTH_REQUIRED'
  | 'BROWSER_BRIDGE_UNAVAILABLE'
  | 'COMMAND_NOT_ALLOWED'
  | 'WRITE_ACTION_BLOCKED'
  | 'OUTPUT_TRUNCATED'
  | 'RATE_LIMITED'
  | 'NEEDS_FOREGROUND_APPROVAL'
  | 'SITE_CHANGED'
  | 'CLI_NOT_INSTALLED'
  | 'CLI_FAILED'
  | 'CAPABILITY_UNAVAILABLE';

export interface BrowserGatewayPolicyLookup {
  site: string;
  command: string;
}

export interface BrowserGatewayPolicy {
  site: string;
  command: string;
  preferredTool: BrowserGatewayTool;
  toolFallbacks: Array<'opencli' | 'autocli'>;
  riskLevel: BrowserGatewayRiskLevel;
  loginRequired: boolean;
  defaultItems: number;
  maxItems: number;
  maxChars: number;
  foregroundAllowed: boolean;
  browserActionsAllowed: boolean;
  redactionProfile: BrowserGatewayRedactionProfile;
}

export interface BrowserGatewayRequest {
  site: string;
  command: string;
  args?: Record<string, unknown>;
  limit?: number;
  foreground_token?: string;
  agent_group_id?: string | null;
  session_id?: string | null;
}

export interface BrowserGatewayError {
  code: BrowserGatewayErrorCode;
  message: string;
  user_action?: string;
  approval_token?: string;
  retryable: boolean;
}

export interface BrowserGatewayResponse {
  ok: boolean;
  source?: 'opencli' | 'autocli';
  site?: string;
  command?: string;
  args_summary?: Record<string, unknown>;
  items?: unknown[];
  citations?: Array<{ title?: string; url: string; source?: string }>;
  truncated?: boolean;
  next_cursor?: string | null;
  used_login_state?: boolean;
  risk_level?: BrowserGatewayRiskLevel;
  body?: string;
  foreground_used?: boolean;
  error?: BrowserGatewayError;
}

export interface BrowserGatewayExecutorInput {
  policy: BrowserGatewayPolicy;
  args: Record<string, unknown>;
  foreground: boolean;
}

export interface BrowserGatewayExecutorSuccess {
  ok: true;
  source: 'opencli' | 'autocli';
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface BrowserGatewayExecutorFailure {
  ok: false;
  source: 'opencli' | 'autocli' | null;
  error: BrowserGatewayError;
  stderr: string;
  durationMs: number;
}

export type BrowserGatewayExecutorResult = BrowserGatewayExecutorSuccess | BrowserGatewayExecutorFailure;

export type { BrowserGatewayForegroundGrant } from '../../shared/types.js';
