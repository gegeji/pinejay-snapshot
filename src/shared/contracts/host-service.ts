import type http from 'node:http';
import type { Duplex } from 'node:stream';

import type { RecordAuditEventInput } from '../db/audit-events.js';
import type { ContainerConfig } from '../groups-host/group-config-contract.js';
import type { Session } from '../types.js';
import type { BoardEndpoint } from './shared/board-endpoints.js';
import type { ReplayDeclaration } from './shared/hook-categories.js';

import type { SessionTurnEvidence } from './shared/session-detail-wire.js';

export type { SessionTurnEvidence };

export interface SessionEvidenceReader {
  readonly name: string;
  read(sessionId: string, turnIds: readonly string[]): SessionTurnEvidence[];
}

/**
 * Long-lived Host resources that an extension declares instead of starting.
 *
 * `setup(api)` only registers. The Host core decides when each phase starts,
 * which shutdown step stops the handle, and what a failure does to startup:
 *
 *   - `prepare`: one-shot persistence work before any listener binds, such as
 *     creating groups, migrating a feature database or seeding tasks. A
 *     handle with a `stop` is stopped just before the central database closes.
 *   - `listen`: a listener that must be up before ingress opens. Stopped with
 *     the other listeners, one at a time in reverse start order.
 *   - `background`: timers and workers that may write or enqueue work. Started
 *     only after every required listener is bound; all stop calls are issued in
 *     the turn shutdown begins and awaited at the background step.
 *   - `ingress`: an intake that bypasses the channel message gate, such as the
 *     local command socket. Started last, immediately before the Host
 *     publishes ready, and stopped together with channel ingress.
 *
 * Within a phase, services start in extension order. Shutdown runs these steps
 * once, in order; a step that times out, throws or reports truncated work
 * makes shutdown unclean, and an unclean shutdown leaves the stores to process
 * exit instead of closing them:
 *
 *   S0 signal turn: ready removed, admission closed; `seal` on `ingress`,
 *      `listen`, `background` and `drain: accepted-work` services; every
 *      background `stop` issued.
 *   S1 ingress: channels stop receiving, inbound drains; `ingress` services
 *      stop alongside.
 *   S2 accepted work: `drain: accepted-work` services stop in start order.
 *   S3 background: the stops issued at S0 are awaited.
 *   S4 containers: running turns finish and write their replies.
 *   S5 delivery: `drain: after-delivery` services are sealed, delivery stops
 *      scheduling and makes its final pass, then those services stop in
 *      reverse start order.
 *   S6 teardown: channels release connections, listeners close.
 *   S7 stores: `prepare` handles stop, then the central database closes.
 *
 * Where a service stops depends only on `phase` and `drain`; an extension
 * cannot place itself before or after a named core step. Services do not
 * restart while the Host runs: each catches its own per-tick errors.
 */
export const HOST_SERVICE_PHASES = ['prepare', 'listen', 'background', 'ingress'] as const;
export type HostServicePhase = (typeof HOST_SERVICE_PHASES)[number];

/**
 * A stop position other than the phase default:
 *
 *   - `accepted-work`: after the inbound drain and before background workers
 *     are awaited, for a service that finishes work it already accepted.
 *   - `after-delivery`: after the final delivery pass, for a resource the
 *     delivery engine still uses while it drains.
 */
export const HOST_SERVICE_DRAINS = ['accepted-work', 'after-delivery'] as const;
export type HostServiceDrain = (typeof HOST_SERVICE_DRAINS)[number];

/**
 * `fail-start`: a start error stops Host startup, as a required resource.
 * `degrade`: the error is recorded and startup continues without the service.
 */
export type HostServiceFailurePolicy = 'fail-start' | 'degrade';

export interface HostServiceContext {
  readonly rehearsal: boolean;
  readonly probeTargets?: () => readonly HostServiceProbe[];
}

export interface HostServiceProbe {
  readonly name: string;
  readonly host: string;
  readonly port: number;
}

export interface HostService<T = unknown> {
  readonly name: string;
  readonly phase: HostServicePhase;
  readonly failure: HostServiceFailurePolicy;
  /**
   * Services this one needs, as `<extension id>/<service name>`. Each must be
   * in an earlier phase, or earlier in the same phase; a missing, later or
   * cyclic requirement fails composition. When a required service degraded,
   * was disabled or was skipped, this one is skipped and recorded as
   * `extension.service-skipped`.
   */
  readonly requires?: readonly string[];
  readonly drain?: HostServiceDrain;
  /**
   * Decides at start time whether this service runs at all. A disabled service
   * records no stop. Evaluated after earlier services in the same extension
   * started, so a background worker can depend on a prepare result.
   */
  readonly enabled?: (context: HostServiceContext) => boolean;
  readonly start: (context: HostServiceContext) => T | Promise<T>;
  /**
   * Synchronous and idempotent: from now on refuse new work and let accepted
   * work finish. Called at the service's sealing moment (S0, or S5 for
   * `after-delivery`); a service still starting then is sealed as soon as its
   * start completes. A throw is recorded and shutdown continues.
   */
  readonly seal?: (handle: T) => void;
  /**
   * Stop the handle returned by `start`. The core calls it at most once even
   * when shutdown is requested repeatedly. Resolving to `false` means the
   * service stopped but cut accepted work short; the step is then unclean.
   */
  readonly stop?: (handle: T) => void | boolean | Promise<void | boolean>;
  readonly stopTimeoutMs?: number;
  readonly probe?: (handle: T) => HostServiceProbe | null;
}

export interface ContainerServiceIdentity {
  readonly agentGroupId: string;
  readonly sessionId: string;
  readonly runtimeRoute?: {
    readonly runtime: string;
    readonly model: string;
    readonly authMode: 'oauth' | 'api-key';
  };
}

export interface ContainerService {
  readonly name: string;
  readonly pathPrefix: string;
  readonly urlEnv: string;
  readonly bearerEnv?: string;
  readonly agentGroupIdEnv?: string;
  /**
   * The agent groups whose containers get this service. Other groups' containers
   * receive none of its environment, and the bridge refuses their bearer on
   * this route, since every container holds the same per-container bearer under
   * a service-neutral name. Absent means every agent group. A function is
   * called at each container start and on every request, so a list kept in a
   * setting takes effect without a restart and an emptied list refuses calls
   * from containers that are already running.
   */
  readonly agentGroupIds?: readonly string[] | (() => readonly string[]);
  readonly matchesAgentGroup?: (agentGroupId: string) => boolean;
  readonly createHandler: (deps: {
    resolveBearerIdentity: (bearer: string) => ContainerServiceIdentity | null;
  }) => http.RequestListener;
}

export function containerServiceGroupIds(service: ContainerService): readonly string[] | undefined {
  return typeof service.agentGroupIds === 'function' ? service.agentGroupIds() : service.agentGroupIds;
}

export function containerServiceServesGroup(service: ContainerService, agentGroupId: string): boolean {
  const groups = containerServiceGroupIds(service);
  if (groups === undefined && !service.matchesAgentGroup) return true;
  return (groups?.includes(agentGroupId) ?? false) || (service.matchesAgentGroup?.(agentGroupId) ?? false);
}

export function scopeContainerServiceBearer(
  service: ContainerService,
  resolve: (bearer: string) => ContainerServiceIdentity | null,
  sharedDataAllowed: (agentGroupId: string) => boolean = () => true,
): (bearer: string) => ContainerServiceIdentity | null {
  return (bearer) => {
    const identity = resolve(bearer);
    return identity &&
      containerServiceServesGroup(service, identity.agentGroupId) &&
      (sharedDataAllowed(identity.agentGroupId) || containerServiceGroupIds(service)?.includes(identity.agentGroupId))
      ? identity
      : null;
  };
}

export function containerServiceForwardedEnv(service: ContainerService): string[] {
  return service.bearerEnv ? [service.urlEnv, service.bearerEnv] : [service.urlEnv];
}

export interface OutboundKindRow {
  readonly id: string;
  readonly kind: string;
  readonly content: string;
}

export interface OutboundKindContext {
  readonly agentGroupId: string;
  readonly sessionId: string;
  readonly attempts: number;
  readonly scheduleRetry: (lastError: string) => Promise<OutboundKindRetry>;
}

export interface OutboundKindRetry {
  readonly attempts: number;
  readonly nextAttemptAt: string;
}

export type WithSessionInboundDb = <T>(fn: (db: import('better-sqlite3').Database) => T) => Promise<T>;

export interface OutboundKindHandler {
  readonly kind: string;
  readonly replay?: ReplayDeclaration;
  readonly handle: (
    row: OutboundKindRow,
    context: OutboundKindContext,
    withInboundDb: WithSessionInboundDb,
  ) => Promise<void>;
}

export interface ChannelOutboundFile {
  readonly filename: string;
  readonly data: Buffer;
  readonly mimeType?: string;
}

export interface ChannelOutboundRenderContext {
  readonly agentGroupId: string;
  readonly sessionId: string;
  readonly messageId: string;
}

export interface ChannelOutboundKind {
  readonly kind: string;
  readonly replay?: ReplayDeclaration;
  readonly skipChannelTypes?: readonly string[];
  readonly render: (
    content: Readonly<Record<string, unknown>>,
    context: ChannelOutboundRenderContext,
  ) => Promise<{ readonly text: string; readonly files: readonly ChannelOutboundFile[] }>;
}

export interface ContainerMountContribution {
  readonly hostPath: string;
  readonly containerPath: string;
  readonly readonly: boolean;
}

export interface ContainerConfigContext {
  readonly agentGroupId: string;
  readonly sessionDir: string;
  readonly sharedDataAllowed: boolean;
  readonly mounts: readonly ContainerMountContribution[];
}

export interface ContainerPrepareContext {
  readonly agentGroupId: string;
  readonly sessionId: string;
}

export interface ContainerMcpContext {
  readonly session: Session;
  readonly provider: string;
  readonly sharedDataAllowed: boolean;
  readonly config: ContainerConfig;
}

export interface ContainerEnvContext {
  readonly agentGroupId: string;
  readonly config: Readonly<ContainerConfig>;
  readonly sharedDataAllowed: boolean;
  readonly hostAddress: string;
}

export interface ContainerEnvEntry {
  readonly name: string;
  readonly value: string;
  readonly secret?: boolean;
  readonly forward?: boolean;
}

/**
 * Container settings a feature needs in every container it serves. The hooks
 * run on every container start in extension order, and a throwing hook refuses
 * the start: a container without a file, mount or variable its feature relies
 * on fails later in a way that points nowhere near the cause.
 *
 * - `prepare` runs first, before the configuration is materialized, for
 *   per-session files and configuration repairs.
 * - `mcpServers` runs once the provider is resolved, and again on the revision
 *   candidate so both configurations compare equal.
 * - `mounts` runs after the provider contribution and sees the mounts planned
 *   so far, so it can skip a path another contributor already mounts.
 * - `env` runs while the runtime arguments are built.
 * - `trustedTimeoutTools` names container tools whose declared wall-clock
 *   budget the stuck-claim check honours while the tool runs.
 */
export interface ContainerConfigContribution {
  readonly name: string;
  readonly allowSharedData?: (agentGroupId: string) => boolean;
  readonly prepare?: (context: ContainerPrepareContext) => void | Promise<void>;
  readonly mcpServers?: (context: ContainerMcpContext) => void;
  readonly mounts?: (context: ContainerConfigContext) => readonly ContainerMountContribution[];
  readonly env?: (context: ContainerEnvContext) => readonly ContainerEnvEntry[];
  readonly trustedTimeoutTools?: readonly string[];
}

/** Any extension may narrow access; none can override another extension's denial. */
export function containerSharedDataAllowed(
  contributions: readonly ContainerConfigContribution[],
  agentGroupId: string,
): boolean {
  return contributions.every((entry) => entry.allowSharedData?.(agentGroupId) !== false);
}

/**
 * Runtime Board writes the core write plane runs for an extension. The core
 * matches the route, writes the requested and terminal audit rows, keeps the
 * operation idempotent and publishes the receipt; the extension does the work.
 * Each operation has at most one provider.
 */
export interface BoardWriteBackends {
  readonly deleteWidget?: (widgetId: string) => {
    readonly found: boolean;
    readonly alreadyDeleted?: boolean;
    readonly title?: string | null;
  };
  readonly acceptSuggestedJob?: (session: Session, suggestionId: string) => Promise<void>;
  readonly dismissSuggestedJob?: (session: Session, suggestionId: string) => Promise<void>;
}

export interface SweepJobContext {
  readonly now: Date;
  readonly rehearsal?: boolean;
}

/**
 * Work the Host sweep runs once per tick, not per session.
 *
 * `run` executes inline at the job slot of the tick. A returned promise is not
 * awaited by the tick; the sweep tracks it so shutdown waits for it. A thrown
 * error is logged with `failureLabel` and never stops the tick.
 */
export interface SweepJob {
  readonly name: string;
  readonly failureLabel: string;
  readonly watchdogMs?: number;
  readonly run: (context: SweepJobContext) => void | Promise<void>;
}

export interface BoardRouteContext {
  readonly actorId: string;
  readonly recordAudit: (input: RecordAuditEventInput) => void;
  readonly listener: 'local' | 'public';
  readonly loopbackToken: string | null;
  readonly websiteSession: {
    readonly username: string;
    readonly provider: string;
    readonly humanSession: boolean;
  } | null;
  readonly bearer?: boolean;
}

/**
 * A Runtime Board route family served before the board's GET-only guard, so it
 * may accept POST and hold SSE streams. `handle` returns false for a matched
 * path it does not serve, which the board answers with 404. `closeStreams` ends held
 * streams before the board listener closes; otherwise `server.close()` waits
 * on open browsers.
 */
export interface BoardRoute {
  readonly name: string;
  readonly pathPrefix: string;
  /**
   * Every endpoint the route serves, for the panel API index. Each path
   * starts with `pathPrefix`; registration fails on an empty list or a bad
   * pattern, and a request that fits no listed endpoint is answered 404
   * without calling `handle`.
   */
  readonly endpoints: readonly BoardEndpoint[];
  readonly matches?: (method: string, pathname: string) => boolean;
  readonly handle: (
    method: string,
    pathname: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    context: BoardRouteContext,
  ) => Promise<boolean>;
  readonly closeStreams?: () => void;
  readonly upgrade?: (
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    context: BoardRouteContext,
    stillAuthorized: () => boolean,
  ) => void;
  readonly tokenExempt?: (method: string, pathname: string) => boolean;
  readonly publicDenied?: (method: string, pathname: string) => boolean;
  /**
   * A machine credential the route issues. A request whose Bearer value starts
   * with `prefix` reaches only what `allows` names; on either listener every
   * other request carrying it is refused with 403 before any route sees it. On
   * the local listener it replaces the loopback token only for those requests,
   * and the route must check the secret itself.
   */
  readonly machineToken?: {
    readonly prefix: string;
    readonly allows: (method: string, pathname: string) => boolean;
  };
  readonly publicExempt?: (method: string, pathname: string) => boolean;
}
