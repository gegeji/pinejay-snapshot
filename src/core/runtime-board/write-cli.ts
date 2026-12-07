import fs from 'node:fs';
import path from 'node:path';

import {
  CLI_PANEL_WRITES_SETTING,
  CliCommandError,
  NCL_OPERATION_PREFIX,
  NCL_OPERATOR_ACTOR,
  assertPanelWriteAllowed,
  confirmed,
  panelWriteActor,
  panelWriteOperationId,
  panelWriteResult,
  panelWritesMode,
  type CliOperation,
  type CliResource,
} from '../../shared/contracts/cli-resource.js';
import type { CallerContext } from '../../shared/contracts/shared/ncl-frame.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getAuditEvents } from '../../shared/db/audit-events.js';
import { getSession } from '../../shared/db/sessions.js';
import { readHostSetting } from '../../shared/extension-host/host-settings.js';
import { agentActorId } from '../../shared/runtime-board/agent-credentials.js';
import { PUBLIC_ACCESS_PATH } from '../../shared/runtime-board/public-access-settings.js';
import type { BoardWriteBackends } from '../../shared/contracts/host-service.js';
import { queryGroupConfig, redactGroupConfigView } from './group-config-read.js';
import { createRuntimeBoardWriteRouter } from './write-backends.js';
import type { RuntimeBoardWriteRouter, WriteRequest, WriteRouteResult } from './write-routes.js';

export interface BoardWriteHandler {
  handle(req: WriteRequest): Promise<WriteRouteResult | null>;
}

const BASE = '/api/runtime-board';

type Args = Record<string, unknown>;

function text(args: Args, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = args[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number') return String(value);
  }
  return undefined;
}

function need(args: Args, flag: string, ...names: string[]): string {
  const value = text(args, ...names);
  if (!value) throw new CliCommandError('invalid-args', `--${flag} is required`);
  return value;
}

const seg = encodeURIComponent;

function agentActor(sessionId: string): string {
  const session = getSession(sessionId);
  const group = session ? getAgentGroup(session.agent_group_id) : undefined;
  return agentActorId(group?.name ?? sessionId);
}

function configInput(args: Args, ctx: CallerContext): unknown {
  const inline = args.config;
  const file = text(args, 'file');
  if (inline !== undefined && file) throw new CliCommandError('invalid-args', 'Use --config or --file, not both');
  let raw: string;
  if (file) {
    if (ctx.caller !== 'host' || typeof args._origin_session_id === 'string')
      throw new CliCommandError('forbidden', '--file is for the Host operator; pass --config <json> instead');
    raw = fs.readFileSync(path.resolve(file), 'utf8');
  } else if (typeof inline === 'string') {
    raw = inline;
  } else {
    throw new CliCommandError('invalid-args', '--config <json> or --file <path> is required');
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new CliCommandError('invalid-args', `config is not JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

interface WriteSpec {
  description: string;
  request: (args: Args, ctx: CallerContext) => { pathname: string; body?: Args };
}

function guard(args: Args, ctx: CallerContext): void {
  assertPanelWriteAllowed(panelWritesMode(readHostSetting(CLI_PANEL_WRITES_SETTING)), args, ctx);
}

function writeOperation(router: () => BoardWriteHandler, spec: WriteSpec): CliOperation {
  return {
    access: 'approval',
    description: spec.description,
    guard,
    handler: async (args, ctx) => {
      const { pathname, body = {} } = spec.request(args, ctx);
      const opId = panelWriteOperationId(args, () => newId('op'));
      const answer = await router().handle({
        method: 'POST',
        pathname,
        body: { ...body, opId, ...(confirmed(args) ? { confirm: true } : {}) },
        entry: 'local',
        actorId: panelWriteActor(args, ctx, agentActor),
      });
      if (!answer) throw new CliCommandError('handler-error', `The panel has no write route ${pathname}`);
      return { opId, ...panelWriteResult(answer) };
    },
  };
}

function readOperation(
  description: string,
  read: (args: Args) => Promise<unknown> | unknown,
  only?: (args: Args, ctx: CallerContext) => void,
): CliOperation {
  return { access: 'open', description, ...(only ? { guard: only } : {}), handler: async (args) => read(args) };
}

function hostOperatorOnly(_args: Args, ctx: CallerContext): void {
  if (ctx.caller !== 'host') throw new CliCommandError('forbidden', 'Only the Host operator can read this');
}

async function readRoute(router: () => BoardWriteHandler, pathname: string): Promise<unknown> {
  const answer = await router().handle({
    method: 'GET',
    pathname,
    body: {},
    entry: 'local',
    actorId: NCL_OPERATOR_ACTOR,
  });
  if (!answer) throw new CliCommandError('handler-error', `The panel has no route ${pathname}`);
  return panelWriteResult(answer);
}

const CONFIRM = 'Without --yes it only shows what would happen.';
const OP_ID = 'Add --op-id <id> to make a retry return the first result.';

export function boardWriteCliResource(router: () => BoardWriteHandler): CliResource {
  const write = (spec: WriteSpec) => writeOperation(router, spec);
  return {
    name: 'board',
    plural: 'board',
    table: 'audit_events',
    idColumn: 'id',
    columns: [],
    operations: {},
    description:
      'The panel write operations, run through the same handler, confirmation and audit as the web page. ' +
      `Writes need --yes where the page asks to confirm and answer JSON with "applied". ${CLI_PANEL_WRITES_SETTING}: ` +
      'off stops them, host (default) allows only the Host operator, on lets agents run them with approval.',
    customOperations: {
      'issue-ack': write({
        description: `Silence a problem until a time, or lift it: --id <issueKey> (--until <ISO time> | --clear) [--reason <text>]. ${OP_ID}`,
        request: (args) => {
          const key = need(args, 'id', 'id');
          const clear = args.clear === true || args.clear === 'true';
          const until = text(args, 'until');
          if (clear === Boolean(until))
            throw new CliCommandError('invalid-args', 'Give either --until <ISO time> or --clear');
          return {
            pathname: `${BASE}/issues/${seg(key)}/ack`,
            body: { until: clear ? null : until, ...(text(args, 'reason') ? { reason: text(args, 'reason') } : {}) },
          };
        },
      }),
      'stop-container': write({
        description: `Stop the running container of a session: --session <id> [--reason <text>] [--yes]. ${CONFIRM}`,
        request: (args) => ({
          pathname: `${BASE}/sessions/${seg(need(args, 'session', 'session', 'id'))}/stop-container`,
          body: text(args, 'reason') ? { reason: text(args, 'reason') } : {},
        }),
      }),
      'cancel-task': write({
        description: `Cancel the turn a task is running now: --session <id> --task <id> [--yes]. ${CONFIRM}`,
        request: (args) => ({
          pathname: `${BASE}/sessions/${seg(need(args, 'session', 'session'))}/tasks/${seg(need(args, 'task', 'task'))}/cancel-current`,
        }),
      }),
      'delivery-cancel': write({
        description: `Cancel a pending delivery: --session <id> --message <id> [--reason <text>] [--yes]. ${CONFIRM}`,
        request: (args) => ({
          pathname: `${BASE}/sessions/${seg(need(args, 'session', 'session'))}/delivery/${seg(need(args, 'message', 'message'))}/cancel`,
          body: text(args, 'reason') ? { reason: text(args, 'reason') } : {},
        }),
      }),
      'delivery-retry': write({
        description: `Retry a failed delivery now: --session <id> --message <id>. ${OP_ID}`,
        request: (args) => ({
          pathname: `${BASE}/sessions/${seg(need(args, 'session', 'session'))}/delivery/${seg(need(args, 'message', 'message'))}/retry-now`,
        }),
      }),
      'suggested-job-accept': write({
        description: `Accept a suggested scheduled task: --session <id> --suggestion <id>. ${OP_ID}`,
        request: (args) => ({
          pathname: `${BASE}/sessions/${seg(need(args, 'session', 'session'))}/suggested-jobs/${seg(need(args, 'suggestion', 'suggestion'))}/accept`,
        }),
      }),
      'suggested-job-dismiss': write({
        description: `Dismiss a suggested scheduled task: --session <id> --suggestion <id>. ${OP_ID}`,
        request: (args) => ({
          pathname: `${BASE}/sessions/${seg(need(args, 'session', 'session'))}/suggested-jobs/${seg(need(args, 'suggestion', 'suggestion'))}/dismiss`,
        }),
      }),
      backup: write({
        description: `Back up the installation's state: [--yes]. ${CONFIRM}`,
        request: () => ({ pathname: `${BASE}/backup` }),
      }),
      'spawn-pause': write({
        description: `Pause or resume starting new containers: (--on | --off) [--reason <text>]. ${OP_ID}`,
        request: (args) => {
          const on = args.on === true || args.on === 'true';
          const off = args.off === true || args.off === 'true';
          if (on === off) throw new CliCommandError('invalid-args', 'Give either --on or --off');
          return {
            pathname: `${BASE}/spawn-pause`,
            body: { on, ...(text(args, 'reason') ? { reason: text(args, 'reason') } : {}) },
          };
        },
      }),
      'group-config-save': write({
        description:
          'Save a group configuration as the page does: --id <group> (--config <json> | --file <path>) ' +
          '[--expected-revision <revision id>] [--yes]. Fields left out keep their value; MCP secrets shown as ' +
          `<redacted> keep the stored value. Takes effect when the container next starts. ${CONFIRM}`,
        request: (args, ctx) => ({
          pathname: `${BASE}/group-configs/${seg(need(args, 'id', 'id'))}`,
          body: {
            config: configInput(args, ctx),
            ...(text(args, 'expected_revision') ? { expectedRevisionId: text(args, 'expected_revision') } : {}),
          },
        }),
      }),
      'group-create': write({
        description: `Create a group as the setup wizard does: --config <json> | --file <path>. ${OP_ID}`,
        request: (args, ctx) => ({ pathname: `${BASE}/groups`, body: { config: configInput(args, ctx) } }),
      }),
      'group-delete': write({
        description: `Delete a group and its records; refused while it has a running container: --id <group> [--yes]. ${CONFIRM}`,
        request: (args) => ({ pathname: `${BASE}/groups/${seg(need(args, 'id', 'id'))}/delete` }),
      }),
      'group-rebuild': write({
        description: `Stop every running container of a group so each starts with the saved config: --id <group> [--reason <text>] [--yes]. ${CONFIRM}`,
        request: (args) => ({
          pathname: `${BASE}/groups/${seg(need(args, 'id', 'id'))}/rebuild`,
          body: text(args, 'reason') ? { reason: text(args, 'reason') } : {},
        }),
      }),
      'group-archive': write({
        description: `Archive a group: --id <group> [--reason <text>]. ${OP_ID}`,
        request: (args) => ({
          pathname: `${BASE}/groups/${seg(need(args, 'id', 'id'))}/archive`,
          body: { archived: true, ...(text(args, 'reason') ? { reason: text(args, 'reason') } : {}) },
        }),
      }),
      'group-unarchive': write({
        description: `Bring an archived group back: --id <group> [--reason <text>]. ${OP_ID}`,
        request: (args) => ({
          pathname: `${BASE}/groups/${seg(need(args, 'id', 'id'))}/archive`,
          body: { archived: false, ...(text(args, 'reason') ? { reason: text(args, 'reason') } : {}) },
        }),
      }),
      'widget-delete': write({
        description: `Delete a widget from the gallery: --id <widget> [--yes]. ${CONFIRM}`,
        request: (args) => ({ pathname: `${BASE}/widgets/${seg(need(args, 'id', 'id'))}/delete` }),
      }),
      'backup-status': readOperation('The backup archives with size and time.', () =>
        readRoute(router, `${BASE}/backup/status`),
      ),
      'spawn-pause-status': readOperation('Whether starting new containers is paused, by whom and why.', () =>
        readRoute(router, `${BASE}/spawn-pause`),
      ),
      'public-access-status': readOperation(
        'The panel public-access setting. Changing it is done by a person in the panel.',
        () => readRoute(router, PUBLIC_ACCESS_PATH),
      ),
      'group-config-get': readOperation(
        'One group configuration as the page reads it, MCP secrets redacted, with its revision id: --id <group>.',
        (args) => {
          const id = need(args, 'id', 'id');
          const view = queryGroupConfig(id);
          if (!view) throw new CliCommandError('not-found', `group not found: ${id}`);
          return redactGroupConfigView(view);
        },
      ),
      audit: readOperation(
        'Host operator only: audit records of panel writes run through ncl (board and memory-policy), newest first: ' +
          '[--op-id <id>] [--limit <N>, default 50].',
        (args) => {
          const op = text(args, 'op_id');
          const limit = Number(args.limit ?? 50);
          return {
            events: getAuditEvents({
              ...(op ? { operationId: op.startsWith(NCL_OPERATION_PREFIX) ? op : `${NCL_OPERATION_PREFIX}${op}` } : {}),
              operationIdPrefix: NCL_OPERATION_PREFIX,
              limit: Number.isInteger(limit) && limit > 0 ? limit : 50,
            }),
          };
        },
        hostOperatorOnly,
      ),
    },
  };
}

const planes = new WeakMap<object, { router: RuntimeBoardWriteRouter; cli: { resources: CliResource[] } }>();

export function boardWritePlane(registrations: { readonly boardWriteBackends: BoardWriteBackends }): {
  router: RuntimeBoardWriteRouter;
  cli: { resources: CliResource[] };
} {
  let plane = planes.get(registrations);
  if (!plane) {
    const router = createRuntimeBoardWriteRouter(registrations.boardWriteBackends);
    plane = { router, cli: { resources: [boardWriteCliResource(() => router)] } };
    planes.set(registrations, plane);
  }
  return plane;
}
