/**
 * Provider-neutral turn and tool events, and the translators that produce
 * them from each provider's native stream.
 *
 * Extensions observe these through `on('turn_start' | 'turn_end' |
 * 'tool_execution_end')` and never see a provider wire format; the core also
 * reads `tool_execution_start` for its side-effect ledger. A provider
 * adapter owns one translator per query and hands every translated event to
 * the sink the loop passed in `QueryInput.neutralEvents`.
 *
 * Tool coverage follows what each adapter can see: the Claude adapter sees
 * every tool through its PreToolUse/PostToolUse hooks; the Codex adapter
 * translates `mcpToolCall`, `commandExecution`, `fileChange` and `webSearch`
 * items. A tool whose start was seen but whose end never
 * arrives (an interrupted turn) is reported at turn end with status
 * `failure`, so observers count every dispatched call once.
 */

export interface NeutralTurnStartEvent {
  readonly type: 'turn_start';
  readonly turnId: string | null;
  readonly provider: string;
  readonly at: string;
}

export interface NeutralToolExecutionStartEvent {
  readonly type: 'tool_execution_start';
  readonly turnId: string | null;
  readonly provider: string;
  readonly at: string;
  readonly toolCallId: string;
  /** For MCP tools, `mcp__<server>__<tool>` on every provider. */
  readonly toolName: string;
  readonly input: unknown;
}

export interface NeutralToolExecutionEndEvent {
  readonly type: 'tool_execution_end';
  readonly turnId: string | null;
  readonly provider: string;
  readonly at: string;
  readonly toolCallId: string;
  /** For MCP tools, `mcp__<server>__<tool>` on every provider. */
  readonly toolName: string;
  readonly input: unknown;
  readonly output: unknown;
  readonly status: 'success' | 'failure';
  /** When the call was dispatched; equals `at` when the adapter saw only its end. */
  readonly startedAt: string;
  /** Files or other artifacts the tool produced, by path or id. */
  readonly artifacts?: readonly string[];
}

export interface NeutralTurnEndEvent {
  readonly type: 'turn_end';
  readonly turnId: string | null;
  readonly provider: string;
  readonly at: string;
  readonly outcome: 'success' | 'error' | 'interrupted';
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  };
}

export type NeutralAgentEvent =
  NeutralTurnStartEvent | NeutralToolExecutionStartEvent | NeutralToolExecutionEndEvent | NeutralTurnEndEvent;
export type NeutralAgentEventType = NeutralAgentEvent['type'];

export interface NeutralAgentEventSink {
  emit(event: NeutralAgentEvent): Promise<void>;
}

export interface ProviderEventTranslator<Raw> {
  readonly provider: string;
  translate(raw: Raw, turnId: string | null): readonly NeutralAgentEvent[];
}

export function sanitizeMcpServerName(serverName: string): string {
  return serverName.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** The `mcp__<server>__<tool>` name the Claude SDK hands its tool hooks, built from Codex's `{server, tool}`. */
export function mcpToolName(server: string, tool: string): string {
  return `mcp__${sanitizeMcpServerName(server)}__${tool}`;
}

interface OpenToolCall {
  readonly toolName: string;
  readonly input: unknown;
  readonly startedAt: string;
}

class ToolCallBook {
  private readonly open = new Map<string, OpenToolCall>();
  private started = false;
  private ended = false;

  constructor(private readonly provider: string) {}

  turnStart(turnId: string | null, at: string): NeutralAgentEvent[] {
    if (this.started) return [];
    this.started = true;
    return [{ type: 'turn_start', turnId, provider: this.provider, at }];
  }

  toolStarted(
    id: string,
    toolName: string,
    input: unknown,
    turnId: string | null,
    at: string,
  ): NeutralToolExecutionStartEvent[] {
    if (this.open.has(id)) return [];
    this.open.set(id, { toolName, input, startedAt: at });
    return [{ type: 'tool_execution_start', turnId, provider: this.provider, at, toolCallId: id, toolName, input }];
  }

  toolEnded(
    id: string,
    fallback: { toolName: string; input: unknown },
    status: 'success' | 'failure',
    output: unknown,
    turnId: string | null,
    at: string,
  ): NeutralToolExecutionEndEvent {
    const open = this.open.get(id);
    this.open.delete(id);
    return {
      type: 'tool_execution_end',
      turnId,
      provider: this.provider,
      at,
      toolCallId: id,
      toolName: open?.toolName ?? fallback.toolName,
      input: open ? open.input : fallback.input,
      output,
      status,
      startedAt: open?.startedAt ?? at,
    };
  }

  isOpen(id: string): boolean {
    return this.open.has(id);
  }

  turnEnd(
    turnId: string | null,
    at: string,
    outcome: NeutralTurnEndEvent['outcome'],
    usage?: NeutralTurnEndEvent['usage'],
  ): NeutralAgentEvent[] {
    if (this.ended) return [];
    this.ended = true;
    const events: NeutralAgentEvent[] = [];
    for (const [id, open] of this.open) {
      events.push({
        type: 'tool_execution_end',
        turnId,
        provider: this.provider,
        at,
        toolCallId: id,
        toolName: open.toolName,
        input: open.input,
        output: null,
        status: 'failure',
        startedAt: open.startedAt,
      });
    }
    this.open.clear();
    events.push({ type: 'turn_end', turnId, provider: this.provider, at, outcome, ...(usage ? { usage } : {}) });
    return events;
  }
}

function usageOf(usage: { tokensIn: number | null; tokensOut: number | null } | null | undefined) {
  if (!usage) return undefined;
  return {
    ...(usage.tokensIn !== null ? { inputTokens: usage.tokensIn } : {}),
    ...(usage.tokensOut !== null ? { outputTokens: usage.tokensOut } : {}),
  };
}

export type ClaudeNeutralRaw =
  | { readonly kind: 'query-start' }
  | {
      readonly kind: 'tool-dispatched';
      readonly toolUseId?: string;
      readonly toolName: string;
      readonly input: unknown;
    }
  | {
      readonly kind: 'tool-finished';
      readonly hookEventName: 'PostToolUse' | 'PostToolUseFailure';
      readonly toolUseId?: string;
      readonly toolName: string;
      readonly input: unknown;
      readonly response: unknown;
    }
  | {
      readonly kind: 'result';
      readonly isError: boolean;
      readonly usage?: { tokensIn: number | null; tokensOut: number | null } | null;
    }
  | { readonly kind: 'stream-end'; readonly outcome: 'error' | 'interrupted' };

export class ClaudeNeutralEventTranslator implements ProviderEventTranslator<ClaudeNeutralRaw> {
  readonly provider = 'claude';
  private readonly book = new ToolCallBook('claude');
  private anonymous = 0;

  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  translate(raw: ClaudeNeutralRaw, turnId: string | null): readonly NeutralAgentEvent[] {
    const at = this.now();
    switch (raw.kind) {
      case 'query-start':
        return this.book.turnStart(turnId, at);
      case 'tool-dispatched': {
        if (!raw.toolUseId) {
          const id = `claude-tool-${++this.anonymous}`;
          return [this.book.toolEnded(id, raw, 'success', null, turnId, at)];
        }
        return this.book.toolStarted(raw.toolUseId, raw.toolName, raw.input, turnId, at);
      }
      case 'tool-finished': {
        if (!raw.toolUseId || !this.book.isOpen(raw.toolUseId)) return [];
        const status = raw.hookEventName === 'PostToolUse' ? 'success' : 'failure';
        return [this.book.toolEnded(raw.toolUseId, raw, status, raw.response ?? null, turnId, at)];
      }
      case 'result':
        return this.book.turnEnd(turnId, at, raw.isError ? 'error' : 'success', usageOf(raw.usage));
      case 'stream-end':
        return this.book.turnEnd(turnId, at, raw.outcome);
    }
  }
}

const CODEX_NATIVE_TOOL_NAMES: Readonly<Record<string, string>> = {
  commandExecution: 'Bash',
  fileChange: 'Edit',
  webSearch: 'WebSearch',
};

export type CodexNeutralRaw =
  | { readonly method: string; readonly params?: Record<string, unknown> }
  | { readonly method: 'nanoclaw/turn-started' }
  | {
      readonly method: 'nanoclaw/turn-ended';
      readonly outcome: NeutralTurnEndEvent['outcome'];
      readonly usage?: { tokensIn: number | null; tokensOut: number | null } | null;
    };

export class CodexNeutralEventTranslator implements ProviderEventTranslator<CodexNeutralRaw> {
  readonly provider = 'codex';
  private readonly book = new ToolCallBook('codex');
  private readonly closed = new Set<string>();
  private anonymous = 0;

  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  translate(raw: CodexNeutralRaw, turnId: string | null): readonly NeutralAgentEvent[] {
    const at = this.now();
    if (raw.method === 'nanoclaw/turn-started' || raw.method === 'turn/started') return this.book.turnStart(turnId, at);
    if (raw.method === 'nanoclaw/turn-ended') {
      const end = raw as Extract<CodexNeutralRaw, { method: 'nanoclaw/turn-ended' }>;
      return this.book.turnEnd(turnId, at, end.outcome, usageOf(end.usage));
    }
    if (raw.method !== 'item/started' && raw.method !== 'item/completed') return [];
    const params = 'params' in raw ? raw.params : undefined;
    const item = params?.item as
      | {
          id?: string;
          type?: string;
          server?: string;
          tool?: string;
          status?: string;
          result?: unknown;
          error?: unknown;
          exitCode?: number | null;
        }
      | undefined;
    if (!item) return [];
    const nativeName = item.type ? CODEX_NATIVE_TOOL_NAMES[item.type] : undefined;
    if (item.type !== 'mcpToolCall' && !nativeName) return [];
    const toolName = nativeName ?? mcpToolName(item.server ?? 'unknown', item.tool ?? 'unknown');
    if (!item.id && nativeName) return [];
    if (!item.id) {
      return [
        this.book.toolEnded(`codex-tool-${++this.anonymous}`, { toolName, input: null }, 'success', null, turnId, at),
      ];
    }
    if (this.closed.has(item.id)) return [];
    if (raw.method === 'item/started') return this.book.toolStarted(item.id, toolName, null, turnId, at);
    this.closed.add(item.id);
    const failed =
      item.status === 'failed' ||
      item.status === 'declined' ||
      (item.error !== undefined && item.error !== null) ||
      (typeof item.exitCode === 'number' && item.exitCode !== 0);
    return [
      this.book.toolEnded(
        item.id,
        { toolName, input: null },
        failed ? 'failure' : 'success',
        item.result ?? null,
        turnId,
        at,
      ),
    ];
  }
}
