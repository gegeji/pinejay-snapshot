import type { SdkErrorClassification } from '@shared/runtime-event-kinds.js';
import type { NeutralAgentEventSink } from './neutral-events.js';

export interface AgentProvider {
  readonly supportsNativeSlashCommands: boolean;

  readonly archivesConversations?: boolean;

  query(input: QueryInput): AgentQuery;

  isSessionInvalid(err: unknown): boolean;

  maybeRotateContinuation?(continuation: string, cwd: string): string | null;

  compactContinuation?(input: CompactInput): Promise<CompactOutcome>;
}

export interface CompactInput {
  continuation: string;
  cwd: string;
  systemContext?: QueryInput['systemContext'];
  onActivity?: () => void;
}

export interface CompactOutcome {
  continuation: string;
}

export interface ProviderOptions {
  assistantName?: string;
  mcpServers?: Record<string, McpServerConfig>;
  env?: Record<string, string | undefined>;
  additionalDirectories?: string[];
  turnInactivityTimeoutMs?: number;
  codexTurnTimeoutMs?: number;
  model?: string;
  effort?: string;
  mcpServerToolAllow?: Record<string, string[]>;
}

export interface QueryInput {
  prompt: string;

  neutralEvents?: NeutralAgentEventSink;
  turnId?: string | null;

  continuation?: string;

  cwd: string;

  systemContext?: {
    instructions?: string;
  };

  executionProfile?: 'normal' | 'review' | 'mcp-only';

  outputSchema?: Record<string, unknown>;

  textDeltas?: boolean;
}

export interface McpStdioServerConfig {
  type?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface McpHttpServerConfig {
  type: 'http' | 'streamableHttp';
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface AgentQuery {
  push(message: string): void;

  end(): void;

  events: AsyncIterable<ProviderEvent>;

  abort(): void;
}

export type ProviderErrorClassification = SdkErrorClassification;

export interface ClassifiedError extends Error {
  classification: ProviderErrorClassification;
}

export function hasProviderClassification(err: unknown): err is ClassifiedError {
  return err instanceof Error && typeof (err as { classification?: unknown }).classification === 'string';
}

export class ToolGuardStartupError extends Error {
  constructor(
    readonly provider: string,
    readonly attempts: string[],
  ) {
    super(`${provider} tool-call guard failed to start: ${attempts.join(' | ')}`);
    this.name = 'ToolGuardStartupError';
  }
}

/**
 * Per-turn token + cost accounting, normalized across providers but carrying the
 * provider-native breakdown verbatim. Built by each provider from its own usage
 * shape (claude SDK `usage`/`total_cost_usd`; codex `thread/tokenUsage/updated`)
 * and ridden out on the `result` event. The host stores tokensIn/tokensOut/costUsd
 * as columns and the full object as agent_traces.usage_json.
 */
export interface ProviderUsage {
  provider: string;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  costEstimated: boolean;
  breakdown: Array<{ key: string; label: string; value: number }>;
  rawUsage?: Record<string, unknown>;
  modelId?: string | null;
  /**
   * true when the counters are a running total for the provider session rather
   * than this turn's usage. Claude's SDK reports `total_cost_usd` and
   * `modelUsage` this way; the host ledger turns adjacent snapshots of one
   * `providerSessionId` into per-turn deltas, and Chronicle traces record the
   * same deltas.
   */
  cumulative?: boolean;
  providerSessionId?: string | null;
  /**
   * What a cumulative snapshot continues from, as the provider observed it at
   * run time: the resumed transcript's cost-state, the previous result of the
   * same query(), or nothing (the totals started at zero). The host subtracts
   * exactly this; it never infers a baseline from earlier ledger rows.
   */
  cumulativeBaseline?: ClaudeCumulativeBaseline;
}

export interface ClaudeModelCounters {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUSD: number;
}

export interface ClaudeCumulativeBaseline {
  source: 'none' | 'cost-state' | 'previous-result';
  costUsd: number | null;
  models: Record<string, ClaudeModelCounters>;
  tokensSinceSplit: { input: number; cacheRead: number; cacheWrite: number; output: number } | null;
}

export type ProviderEvent =
  | { type: 'init'; continuation: string }
  | { type: 'result'; text: string | null; usage?: ProviderUsage; isError?: boolean }
  | { type: 'generated-image'; path: string; filename: string }
  | {
      type: 'error';
      message: string;
      classification?: ProviderErrorClassification;
      model?: string;
      requestId?: string;
      retryInFlight?: boolean;
    }
  | { type: 'progress'; message: string }
  | { type: 'text-delta'; text: string; restart?: boolean }
  | { type: 'activity' }
  | { type: 'compacted'; text: string };
