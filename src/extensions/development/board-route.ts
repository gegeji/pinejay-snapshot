import fs from 'node:fs';

import { timingStage } from '../../shared/runtime-board/request-timing.js';

import type { WorkItem } from './types.js';
import type { BoardRoute, BoardRouteContext } from '../../shared/contracts/host-service.js';
import {
  InvalidQueryError,
  knownErrorBody,
  readBoardJsonBody,
  sendBoardJson,
} from '../../core/runtime-board/http-errors.js';
import { reportConditionProblem } from './condition-reminders.js';
import {
  createDevelopmentReads,
  DevelopmentReadPendingError,
  type DevelopmentReads,
  type RunningBuild,
} from './development-reads.js';
import { readDevelopmentSource } from './development-source.js';
import type { DeskChange } from './desks.js';
import { buildGroupedView } from './groups.js';
import { developmentRoot, openWorkStore, workStorePath, type WorkStore } from './store.js';

const DEVELOPMENT_PATH = '/api/runtime-board/development';
const SOURCE_RE = /^\/api\/runtime-board\/development\/([^/]+)\/sources\/(0|[1-9]\d*)$/;
const DETAIL_RE = /^\/api\/runtime-board\/development\/([^/]+)$/;
const APPROVAL_RE = /^\/api\/runtime-board\/development\/([^/]+)\/approval$/;
const CONDITION_RE = /^\/api\/runtime-board\/development\/([^/]+)\/conditions\/([^/]+)\/(confirm|waive|problem)$/;
const TREE_RE = /^\/api\/runtime-board\/development\/([^/]+)\/(parent|close)$/;
const OFFICE_PATH = `${DEVELOPMENT_PATH}/office`;
const DESK_RE = /^\/api\/runtime-board\/development\/office\/desks\/(desk-[a-f0-9]{8})$/;

type ReadRoute =
  | { kind: 'development-list' }
  | { kind: 'development-approvals' }
  | { kind: 'development-confirmations' }
  | { kind: 'development-groups' }
  | { kind: 'development-office' }
  | { kind: 'development-detail'; id: string }
  | { kind: 'development-source'; id: string; index: number };

function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function matchRead(pathname: string): ReadRoute | null {
  if (pathname === DEVELOPMENT_PATH) return { kind: 'development-list' };
  if (pathname === `${DEVELOPMENT_PATH}/approvals`) return { kind: 'development-approvals' };
  if (pathname === `${DEVELOPMENT_PATH}/confirmations`) return { kind: 'development-confirmations' };
  if (pathname === `${DEVELOPMENT_PATH}/groups`) return { kind: 'development-groups' };
  if (pathname === OFFICE_PATH) return { kind: 'development-office' };
  const source = SOURCE_RE.exec(pathname);
  if (source) {
    const id = decodeSegment(source[1]);
    const index = Number(source[2]);
    return id === null || !Number.isSafeInteger(index) ? null : { kind: 'development-source', id, index };
  }
  const detail = DETAIL_RE.exec(pathname);
  if (detail) {
    const id = decodeSegment(detail[1]);
    return id === null ? null : { kind: 'development-detail', id };
  }
  return null;
}

function sendReadFailure(res: Parameters<BoardRoute['handle']>[3], kind: ReadRoute['kind'], err: unknown): void {
  if (err instanceof DevelopmentReadPendingError) {
    sendBoardJson(res, 202, { pending: true, code: 'development_read_pending' });
    return;
  }
  const code =
    kind === 'development-list' ||
    kind === 'development-groups' ||
    kind === 'development-confirmations' ||
    kind === 'development-office'
      ? 'development_list_read_failed'
      : kind === 'development-source'
        ? 'development_source_read_failed'
        : 'development_item_read_failed';
  sendBoardJson(
    res,
    err instanceof InvalidQueryError ? 400 : 500,
    knownErrorBody(err instanceof Error ? err.message : String(err), code),
  );
}

function personOf(context: BoardRouteContext): string | null {
  return context.websiteSession?.humanSession ? context.websiteSession.username : null;
}

export function createDevelopmentBoardRoute(options: {
  accessToken: () => string | null;
  build?: RunningBuild;
}): BoardRoute {
  const openStore = (readonly: boolean) =>
    openWorkStore(process.cwd(), { accessToken: options.accessToken(), readonly });
  let reads: DevelopmentReads | undefined;
  const developmentReads = (): DevelopmentReads =>
    (reads ??= createDevelopmentReads({
      open: () => openStore(true),
      build: options.build,
    }));

  async function readOffice(searchParams: URLSearchParams) {
    const raw = searchParams.get('after');
    const after = raw === null ? null : Number(raw);
    if (after !== null && (!Number.isSafeInteger(after) || after < 0))
      throw new InvalidQueryError('after must be a non-negative integer');
    const store = openStore(true);
    try {
      const office = await store.officeAsync();
      const events = after === null ? [] : await store.eventsAsync(after, 200);
      return { ...office, events };
    } finally {
      store.close();
    }
  }

  async function read(route: ReadRoute, searchParams: URLSearchParams, res: Parameters<BoardRoute['handle']>[3]) {
    if (!fs.existsSync(workStorePath())) {
      if (route.kind === 'development-groups') {
        sendBoardJson(res, 200, buildGroupedView([], new Map()));
        return;
      }
      if (route.kind === 'development-office') {
        sendBoardJson(res, 200, { desks: [], review: [], lastEvent: 0, events: [] });
        return;
      }
      const listing =
        route.kind === 'development-list' ||
        route.kind === 'development-approvals' ||
        route.kind === 'development-confirmations';
      sendBoardJson(
        res,
        listing ? 200 : 404,
        listing ? [] : knownErrorBody('development item not found', 'development_item_not_found'),
      );
      return;
    }
    try {
      if (route.kind === 'development-approvals') {
        sendBoardJson(
          res,
          200,
          await timingStage('development.read', () =>
            developmentReads().approvals(searchParams.get('view') === 'processed'),
          ),
        );
        return;
      }
      if (route.kind === 'development-confirmations') {
        sendBoardJson(res, 200, await timingStage('development.read', () => developmentReads().confirmations()));
        return;
      }
      if (route.kind === 'development-groups') {
        sendBoardJson(res, 200, await timingStage('development.read', () => developmentReads().groups()));
        return;
      }
      if (route.kind === 'development-list') {
        sendBoardJson(res, 200, await timingStage('development.read', () => developmentReads().list()));
        return;
      }
      if (route.kind === 'development-office') {
        sendBoardJson(res, 200, await timingStage('development.read', () => readOffice(searchParams)));
        return;
      }
      const detail = await timingStage('development.read', () => developmentReads().detail(route.id));
      if (route.kind === 'development-source') {
        const source = detail?.item.sources[route.index];
        if (!source) {
          sendBoardJson(res, 404, knownErrorBody('development source not found', 'development_source_not_found'));
          return;
        }
        const sourceResult = readDevelopmentSource(developmentRoot(process.cwd()), source);
        sendBoardJson(res, sourceResult.status, sourceResult.body);
        return;
      }
      sendBoardJson(
        res,
        detail ? 200 : 404,
        detail ?? knownErrorBody('development item not found', 'development_item_not_found'),
      );
    } catch (err) {
      sendReadFailure(res, route.kind, err);
    }
  }

  return {
    name: 'development',
    pathPrefix: DEVELOPMENT_PATH,
    endpoints: [
      {
        method: 'GET',
        path: '/api/runtime-board/development',
        access: 'read',
        purpose: 'Development work items with their stage.',
        response:
          'WorkItemListEntry[] (extensions/development/development-reads.ts); 202 {pending} while the store is slow',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/development/approvals',
        access: 'read',
        purpose: 'Design requests waiting for approval, or processed ones.',
        request: 'view=processed',
        response: 'WorkItem[] (extensions/development/development-reads.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/development/confirmations',
        access: 'read',
        purpose: 'User conditions due for confirmation.',
        response: 'PendingConfirmation[] (extensions/development/development-reads.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/development/groups',
        access: 'read',
        purpose: 'Work items grouped by mainline and module.',
        response: 'GroupedView (extensions/development/groups.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/development/office',
        access: 'read',
        purpose:
          'Desks for the office animation: state (working, present, away), running work, the review desk, and stage events.',
        request: 'after (event sequence number; events after it, at most 200, are included)',
        response: 'OfficeView & {events: WorkEvent[]} (extensions/development/desks.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/development/:id',
        access: 'read',
        purpose: 'One work item with conditions, executions and history.',
        response: 'WorkItemDetail (extensions/development/development-reads.ts); 404 when unknown',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/development/:id/sources/:index',
        access: 'read',
        purpose: 'One source document of a work item.',
        response: 'readDevelopmentSource body (extensions/development/development-source.ts)',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/development/:id/approval',
        access: 'write',
        purpose: 'Approve or reject a pending design.',
        request: 'requestId, decision (approve or reject), reason',
        response: '{item}',
        auth: 'Needs a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/development/:id/conditions/:condition/confirm',
        access: 'write',
        purpose: 'Confirm a user condition.',
        request: 'reason',
        response: '{item}',
        auth: 'Needs a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/development/:id/conditions/:condition/waive',
        access: 'write',
        purpose: 'Waive an open condition.',
        request: 'reason',
        response: '{item}',
        auth: 'Needs a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/development/:id/conditions/:condition/problem',
        access: 'write',
        purpose: 'Report a problem with a condition and pause the item.',
        request: 'reason',
        response: '{item}',
        auth: 'Needs a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/development/office/desks/:desk',
        example: '/api/runtime-board/development/office/desks/desk-0a1b2c3d',
        access: 'write',
        purpose: 'Rename, reorder, hide or merge a desk, or take a merged desk back out.',
        request: 'name, order, hidden, mergeInto (desk ID or null); at least one',
        response: '{desk}',
        auth: 'Needs a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/development/:id/parent',
        access: 'write',
        purpose: 'Hang an item under another item, move it, or make it a root.',
        request: 'parent (item ID or null)',
        response: '{item}',
        auth: 'Needs a person signed in on the website.',
      },
      {
        method: 'POST',
        path: '/api/runtime-board/development/:id/close',
        access: 'write',
        purpose: 'Close a mainline; its open child items are withdrawn with it or moved under another item first.',
        request: 'children (keep, withdraw or move), moveTo (item ID, with move)',
        response: 'WorkItemDetail',
        auth: 'Needs a person signed in on the website.',
      },
    ],
    matches: (method, pathname) =>
      method === 'POST'
        ? APPROVAL_RE.test(pathname) || CONDITION_RE.test(pathname) || TREE_RE.test(pathname) || DESK_RE.test(pathname)
        : method === 'GET' && matchRead(pathname) !== null,
    closeStreams: () => {
      reads?.dispose();
      reads = undefined;
    },
    async handle(method, pathname, req, res, context) {
      if (method === 'GET') {
        const route = matchRead(pathname);
        if (!route) return false;
        await read(route, new URL(req.url ?? pathname, 'http://board').searchParams, res);
        return true;
      }
      const deskPath = DESK_RE.exec(pathname);
      if (deskPath) {
        await changeDesk(() => openStore(false), deskPath[1], req, res, context);
        return true;
      }
      const approvalPath = APPROVAL_RE.exec(pathname);
      if (approvalPath) {
        await decideApproval(() => openStore(false), approvalPath[1], req, res, context);
        return true;
      }
      const conditionPath = CONDITION_RE.exec(pathname);
      if (conditionPath) {
        await decideCondition(
          () => openStore(false),
          conditionPath[1],
          conditionPath[2],
          conditionPath[3],
          req,
          res,
          context,
        );
        return true;
      }
      const treePath = TREE_RE.exec(pathname);
      if (treePath) {
        await changeTree(() => openStore(false), treePath[1], treePath[2] as 'parent' | 'close', req, res, context);
        return true;
      }
      return false;
    },
  };
}

async function changeDesk(
  openStore: () => WorkStore,
  id: string,
  req: Parameters<BoardRoute['handle']>[2],
  res: Parameters<BoardRoute['handle']>[3],
  context: BoardRouteContext,
): Promise<void> {
  if (!personOf(context)) {
    sendBoardJson(res, 403, { error: 'website_login_required' });
    return;
  }
  let body: unknown;
  try {
    body = await readBoardJsonBody(req);
  } catch {
    sendBoardJson(res, 400, { error: 'invalid_desk_change' });
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    sendBoardJson(res, 400, { error: 'invalid_desk_change' });
    return;
  }
  if (!fs.existsSync(workStorePath())) {
    sendBoardJson(res, 404, { error: 'desk_not_found' });
    return;
  }
  let store: WorkStore | undefined;
  try {
    store = openStore();
    sendBoardJson(res, 200, { desk: store.updateDesk(id, body as DeskChange) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const missing = message.startsWith('Unknown desk');
    sendBoardJson(res, missing ? 404 : 400, {
      error: missing ? 'desk_not_found' : 'invalid_desk_change',
      detail: message,
    });
  } finally {
    store?.close();
  }
}

async function changeTree(
  openStore: () => WorkStore,
  rawId: string,
  action: 'parent' | 'close',
  req: Parameters<BoardRoute['handle']>[2],
  res: Parameters<BoardRoute['handle']>[3],
  context: BoardRouteContext,
): Promise<void> {
  const username = personOf(context);
  if (!username) {
    sendBoardJson(res, 403, { error: 'website_login_required' });
    return;
  }
  let body: Record<string, unknown>;
  try {
    const parsed = await readBoardJsonBody(req);
    body = (parsed ?? {}) as Record<string, unknown>;
  } catch {
    sendBoardJson(res, 400, { error: 'invalid_tree_change' });
    return;
  }
  const valid =
    typeof body === 'object' &&
    !Array.isArray(body) &&
    (action === 'parent'
      ? Object.keys(body).every((key) => key === 'parent') &&
        (body.parent === null || (typeof body.parent === 'string' && body.parent.length <= 160))
      : Object.keys(body).every((key) => key === 'children' || key === 'moveTo') &&
        ['keep', 'withdraw', 'move'].includes(String(body.children)) &&
        (body.children === 'move'
          ? typeof body.moveTo === 'string' && body.moveTo.length <= 160
          : body.moveTo === undefined));
  if (!valid) {
    sendBoardJson(res, 400, { error: 'invalid_tree_change' });
    return;
  }
  if (!fs.existsSync(workStorePath())) {
    sendBoardJson(res, 404, { error: 'item_not_found' });
    return;
  }
  const id = decodeURIComponent(rawId);
  let store: WorkStore | undefined;
  try {
    store = openStore();
    if (action === 'parent') {
      const parent = body.parent as string | null;
      const item = store.setParent(
        id,
        parent,
        parent
          ? `Hung under ${parent} by ${username} on the website`
          : `Made a root item by ${username} on the website`,
      );
      sendBoardJson(res, 200, { item });
    } else {
      sendBoardJson(
        res,
        200,
        store.closeParent(id, {
          children: body.children as 'keep' | 'withdraw' | 'move',
          ...(body.moveTo !== undefined ? { moveTo: body.moveTo as string } : {}),
          by: username,
        }),
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const missing = message.startsWith('Unknown work item');
    sendBoardJson(res, missing ? 404 : 409, {
      error: missing ? 'item_not_found' : 'tree_change_refused',
      detail: message,
    });
  } finally {
    store?.close();
  }
}

async function decideApproval(
  openStore: () => WorkStore,
  rawId: string,
  req: Parameters<BoardRoute['handle']>[2],
  res: Parameters<BoardRoute['handle']>[3],
  context: BoardRouteContext,
): Promise<void> {
  const username = personOf(context);
  if (!username) {
    sendBoardJson(res, 403, { error: 'website_login_required' });
    return;
  }
  try {
    const parsed = await readBoardJsonBody(req);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendBoardJson(res, 400, { error: 'invalid_approval' });
      return;
    }
    const body = parsed as Record<string, unknown>;
    if (
      Object.keys(body).some((key) => !['requestId', 'decision', 'reason'].includes(key)) ||
      typeof body.requestId !== 'string' ||
      !['approved', 'rejected'].includes(String(body.decision)) ||
      (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 4000))
    ) {
      sendBoardJson(res, 400, { error: 'invalid_approval' });
      return;
    }
    const id = decodeURIComponent(rawId);
    if (!fs.existsSync(workStorePath())) {
      sendBoardJson(res, 404, { error: 'item_not_found' });
      return;
    }
    let store: ReturnType<typeof openWorkStore> | undefined;
    try {
      store = openStore();
      const item = store.decideApproval(
        id,
        body.requestId,
        body.decision as 'approved' | 'rejected',
        username,
        body.reason as string | undefined,
      );
      sendBoardJson(res, 200, { item });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.startsWith('Unknown work item') ? 404 : message.startsWith('Approval request') ? 409 : 500;
      sendBoardJson(res, status, {
        error: status === 409 ? 'approval_changed' : status === 404 ? 'item_not_found' : 'approval_failed',
      });
    } finally {
      store?.close();
    }
  } catch {
    sendBoardJson(res, 400, { error: 'invalid_approval' });
  }
}

async function decideCondition(
  openStore: () => WorkStore,
  rawId: string,
  rawCondition: string,
  action: string,
  req: Parameters<BoardRoute['handle']>[2],
  res: Parameters<BoardRoute['handle']>[3],
  context: BoardRouteContext,
): Promise<void> {
  const username = personOf(context);
  if (!username) {
    sendBoardJson(res, 403, { error: 'website_login_required' });
    return;
  }
  try {
    const parsed = await readBoardJsonBody(req);
    const body = (parsed ?? {}) as Record<string, unknown>;
    if (
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'reason') ||
      ((action === 'waive' || action === 'problem') &&
        (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 4000)) ||
      (action === 'confirm' && body.reason !== undefined)
    ) {
      sendBoardJson(res, 400, { error: 'invalid_condition_decision' });
      return;
    }
    if (!fs.existsSync(workStorePath())) {
      sendBoardJson(res, 404, { error: 'item_not_found' });
      return;
    }
    const id = decodeURIComponent(rawId);
    const condition = decodeURIComponent(rawCondition);
    let store: ReturnType<typeof openWorkStore> | undefined;
    try {
      store = openStore();
      const item =
        action === 'confirm'
          ? store.confirmCondition(id, condition, username)
          : action === 'problem'
            ? reportConditionProblem(store, id, condition, body.reason as string, username)
            : store.waiveCondition(id, condition, username, body.reason as string);
      sendBoardJson(res, 200, { item });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const missing = message.startsWith('Unknown work item') || message.includes('has no condition');
      sendBoardJson(res, missing ? 404 : 409, {
        error: missing ? 'item_not_found' : 'condition_changed',
        detail: message,
      });
    } finally {
      store?.close();
    }
  } catch {
    sendBoardJson(res, 400, { error: 'invalid_condition_decision' });
  }
}
