import type { CallerContext, ErrorCode } from './shared/ncl-frame.js';

export type Access = 'open' | 'approval' | 'hidden';

export interface CliCommand<TArgs = unknown, TData = unknown> {
  name: string;
  description: string;
  access: Access;
  resource?: string;
  /**
   * Set on the generated `list` / `get` handlers of a table resource. They
   * return raw rows carrying the resource's `scopeField`, so the dispatcher
   * filters their output to the caller's agent group. Custom operations return
   * ad-hoc shapes and leave this undefined.
   */
  generic?: 'list' | 'get';
  /**
   * Refuses a call before anything else happens, including an agent's approval
   * request, so an administrator is never asked to approve a call that would be
   * refused. Throws to refuse; sees the normalized args.
   */
  guard?: (args: Record<string, unknown>, ctx: CallerContext) => void;
  parseArgs: (raw: Record<string, unknown>) => TArgs;
  handler: (args: TArgs, ctx: CallerContext) => Promise<TData>;
}

export interface CliColumn {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'json';
  description: string;
  generated?: boolean;
  required?: boolean;
  updatable?: boolean;
  default?: unknown;
  enum?: string[];
}

export interface CliOperation {
  access: Access;
  description: string;
  guard?: (args: Record<string, unknown>, ctx: CallerContext) => void;
  args?: CliColumn[];
  handler: (args: Record<string, unknown>, ctx: CallerContext) => Promise<unknown>;
}

/**
 * How an agent whose `cli_scope` is `group` may use a resource. A resource that
 * declares nothing is not available to such an agent: the dispatcher refuses
 * every one of its commands, so a resource has to opt in.
 */
export interface CliAgentScope {
  /**
   * The whole resource is available, limited to the caller's agent group:
   * `--agent_group_id` and `--group` are filled in and may not name another
   * group, and generic list and get results are filtered by `scopeField`
   * (a resource that offers list or get must declare it).
   */
  group?: {
    /** `--id` is the agent group id itself: filled in, and refused when it names another group. */
    idIsAgentGroup?: boolean;
    /**
     * For a generic get by `--id`: whether the row belongs to the group. When it does not,
     * the answer is the same "not found" a missing row gets, so another group's ids cannot be probed.
     */
    ownsRow?: (id: string, agentGroupId: string) => boolean;
  };
  /**
   * Only these verbs (`get`, `update`, ...) are available, and only for the one row that belongs to the
   * conversation the agent is serving. The row id comes from `resolveId` and never from the caller.
   */
  conversation?: {
    resolveId: (ctx: { sessionId: string; agentGroupId: string; messagingGroupId: string }) => string | undefined;
    verbs: Record<
      string,
      {
        allowedArgs?: readonly string[];
      }
    >;
  };
}

export interface CliResource {
  name: string;
  plural: string;
  table: string;
  description: string;
  idColumn: string;
  scopeField?: string;
  agentScope?: CliAgentScope;
  columns: CliColumn[];
  operations: {
    list?: Access;
    get?: Access;
    create?: Access;
    update?: Access;
    delete?: Access;
  };
  customOperations?: Record<string, CliOperation>;
  /**
   * Runs inside the create transaction after the parent INSERT. This hook is
   * synchronous by design and may only mutate the current central database.
   * Throwing rolls back both the parent row and any companion rows.
   */
  postCreate?: (row: Record<string, unknown>) => void;
  /**
   * Runs after the create transaction commits. Use it for async or external
   * projections that cannot participate in the central SQLite transaction.
   * Failure is logged but never changes the successful create result.
   */
  postCommit?: (row: Record<string, unknown>) => void | Promise<void>;
}

export function defineCliCommand<TArgs, TData>(command: CliCommand<TArgs, TData>): CliCommand {
  return command as CliCommand;
}

export class CliCommandError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'CliCommandError';
  }
}

export const CLI_PANEL_WRITES_SETTING = 'NANOCLAW_CLI_PANEL_WRITES';

export type PanelWritesMode = 'off' | 'host' | 'on';

export function panelWritesMode(value: string | undefined): PanelWritesMode {
  const v = value?.trim().toLowerCase();
  return v === 'off' || v === 'on' ? v : 'host';
}

export function assertPanelWriteAllowed(
  mode: PanelWritesMode,
  args: Record<string, unknown>,
  ctx: CallerContext,
): void {
  if (mode === 'off') {
    throw new CliCommandError('forbidden', `Panel write commands are switched off (${CLI_PANEL_WRITES_SETTING}=off)`);
  }
  const fromAgent = ctx.caller === 'agent' || typeof args._origin_session_id === 'string';
  if (fromAgent && mode !== 'on') {
    throw new CliCommandError(
      'forbidden',
      `Panel write commands are open to the Host operator only (${CLI_PANEL_WRITES_SETTING}=${mode})`,
    );
  }
}

export interface PanelWriteAnswer {
  status: number;
  body: unknown;
}

function failureCode(status: number): ErrorCode {
  if (status === 400) return 'invalid-args';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  return 'handler-error';
}

export function panelWriteResult(answer: PanelWriteAnswer): Record<string, unknown> {
  const body: Record<string, unknown> =
    answer.body && typeof answer.body === 'object' && !Array.isArray(answer.body)
      ? (answer.body as Record<string, unknown>)
      : { value: answer.body };
  if (body.requiresConfirm === true) {
    return { applied: false, ...body, next: 'Nothing changed. Run the same command again with --yes to apply.' };
  }
  if (answer.status >= 200 && answer.status < 300) return { applied: true, status: answer.status, ...body };
  const reason =
    typeof body.error === 'string' ? body.error : typeof body.errorCode === 'string' ? body.errorCode : 'failed';
  throw new CliCommandError(failureCode(answer.status), `${reason} (HTTP ${answer.status})`, {
    status: answer.status,
    ...body,
  });
}

export function confirmed(args: Record<string, unknown>): boolean {
  return args.yes === true || args.yes === 'true';
}

export const NCL_OPERATOR_ACTOR = 'ncl:operator';

export function panelWriteActor(
  args: Record<string, unknown>,
  ctx: CallerContext,
  agentActor: (sessionId: string) => string,
): string {
  if (ctx.caller === 'agent') return agentActor(ctx.sessionId);
  const origin = args._origin_session_id;
  return typeof origin === 'string' && origin ? agentActor(origin) : NCL_OPERATOR_ACTOR;
}

export const NCL_OPERATION_PREFIX = 'ncl-';

export function panelWriteOperationId(args: Record<string, unknown>, fresh: () => string): string {
  const given = typeof args.op_id === 'string' ? args.op_id.trim() : '';
  if (!given) return `${NCL_OPERATION_PREFIX}${fresh()}`;
  return given.startsWith(NCL_OPERATION_PREFIX) ? given : `${NCL_OPERATION_PREFIX}${given}`;
}
