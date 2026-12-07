export const CHRONICLE_AGENT_GROUP_ID = 'chronicle_agent';
export const CHRONICLE_COMPILER_GROUP_ID = 'chronicle_compiler';
export const CHRONICLE_WEB_AGENT_GROUP_ID = 'chronicle_web_agent';
export const CHRONICLE_CHECK_ASSISTANT_GROUP_ID = 'chronicle_check_assistant';
export const CHECK_ASSISTANT_MODEL = 'claude-opus-5-5';

export const CHRONICLE_GROUP_ACTORS: Readonly<Record<string, string>> = {
  [CHRONICLE_CHECK_ASSISTANT_GROUP_ID]: '核对助手',
};

export const CHRONICLE_WRITER_ACTORS: Readonly<Record<string, string>> = {
  [CHRONICLE_AGENT_GROUP_ID]: '对话官',
  [CHRONICLE_COMPILER_GROUP_ID]: '编纂官',
  ...CHRONICLE_GROUP_ACTORS,
};

export function containerWriteActor(input: { op: string; agentGroupId: string; claimed: string | null }): {
  actor: string;
  overridden: string | null;
} {
  const actor = CHRONICLE_WRITER_ACTORS[input.agentGroupId] ?? input.agentGroupId;
  const unsigned = CONTAINER_WRITE_GRANTS[input.op]?.unsigned === true;
  const overridden = !unsigned && input.claimed !== null && input.claimed !== actor ? input.claimed : null;
  return { actor, overridden };
}

export const CHRONICLE_SERVICE_GROUP_IDS: readonly string[] = [
  CHRONICLE_AGENT_GROUP_ID,
  CHRONICLE_COMPILER_GROUP_ID,
  CHRONICLE_WEB_AGENT_GROUP_ID,
  CHRONICLE_CHECK_ASSISTANT_GROUP_ID,
];

export const CHECK_ASSISTANT_WRITE_OPS: ReadonlySet<string> = new Set(['propose-check-view']);

export const CHRONICLE_ENTRY_READ_OPS: ReadonlySet<string> = new Set([
  'view-profile',
  'view-timeline',
  'view-day',
  'view-occurrence',
  'view-fragment',
  'search',
  'query-statements',
  'list-statements',
  'schema',
  'query-sql',
]);

let entryReadGroups: () => ReadonlySet<string> = () => new Set();

export function setChronicleEntryReadGroups(groups: () => ReadonlySet<string>): void {
  entryReadGroups = groups;
}

export function isChronicleEntryReader(agentGroupId: string): boolean {
  return !CHRONICLE_SERVICE_GROUP_IDS.includes(agentGroupId) && entryReadGroups().has(agentGroupId);
}

export function chronicleServiceGroupIds(): readonly string[] {
  return [
    ...CHRONICLE_SERVICE_GROUP_IDS,
    ...[...entryReadGroups()].filter((id) => !CHRONICLE_SERVICE_GROUP_IDS.includes(id)),
  ];
}

export type ChronicleWriteRoute = 'bridge' | 'outbound';

export interface ChronicleWriteGrant {
  readonly groups: readonly string[] | 'any';
  readonly routes: readonly ChronicleWriteRoute[];
  readonly sessionSlot?: number;
  readonly unsigned?: true;
}

export const HOST_ONLY_CHRONICLE_WRITE_OPS: ReadonlySet<string> = new Set([
  'init',
  'migrate',
  'insert-trace',
  'sweep-traces',
  'log-read',
  'answer-check-issue',
  'apply-check-answer-draft',
  'undo-check-answer',
  'reopen-check-issue',
  'record-check-assistant-log',
  'record-check-assistant-said',
  'settle-check-category',
  'settle-check-side-finding',
  'request-entity-summary',
  'claim-fragment-batches',
  'commit-draft-version',
  'set-draft-skip',
  'clear-draft-skip',
  'restore-statement',
  'mark-clarification-asked',
  'add-handoff-fragment',
  'retract-handoff-fragment',
]);

const EDITORS = [CHRONICLE_AGENT_GROUP_ID, CHRONICLE_COMPILER_GROUP_ID] as const;

const bridge = (groups: readonly string[]): ChronicleWriteGrant => ({ groups, routes: ['bridge'] });

export const CONTAINER_WRITE_GRANTS: Readonly<Record<string, ChronicleWriteGrant>> = {
  'add-fragment': bridge(EDITORS),
  'add-entity': bridge(EDITORS),
  'add-pending-topic': bridge(EDITORS),
  'resolve-pending-topic': bridge(EDITORS),
  'add-source-document': bridge(EDITORS),
  'update-entity': bridge(EDITORS),
  'update-fragment': bridge(EDITORS),
  'update-pending-topic': bridge(EDITORS),
  'update-source-document': bridge(EDITORS),
  'delete-entity': bridge(EDITORS),
  'delete-fragment': bridge(EDITORS),
  'merge-entity': bridge(EDITORS),
  'unmerge-entity': bridge(EDITORS),
  'add-entity-negation': bridge(EDITORS),
  'remove-entity-negation': bridge(EDITORS),

  'add-statements': bridge(EDITORS),
  'mark-fragment-nothing-to-record': bridge(EDITORS),
  'retract-statement': bridge(EDITORS),
  'set-statement-rank': bridge(EDITORS),
  'add-identity-link': bridge(EDITORS),
  'resolve-identity-link': bridge(EDITORS),
  'add-occurrence': bridge(EDITORS),
  'assign-occurrence': bridge(EDITORS),
  'set-occurrence-parent': bridge(EDITORS),

  'add-clarification-request': bridge(EDITORS),
  'resolve-clarification-request': bridge(EDITORS),
  'propose-check-view': bridge([CHRONICLE_CHECK_ASSISTANT_GROUP_ID]),
  'update-clarification-request': bridge(EDITORS),

  'set-entity-summary': bridge([CHRONICLE_COMPILER_GROUP_ID]),

  'add-compiler-run': bridge([CHRONICLE_COMPILER_GROUP_ID]),

  'add-fragment-if-new': { groups: [CHRONICLE_AGENT_GROUP_ID], routes: ['outbound'] },
  'complete-trace': { groups: 'any', routes: ['outbound'], sessionSlot: 2, unsigned: true },
};

export type ChronicleAccessDecision = { ok: true } | { ok: false; reason: string };

export function authorizeContainerWrite(input: {
  op: string;
  agentGroupId: string;
  route: ChronicleWriteRoute;
}): ChronicleAccessDecision {
  const { op, agentGroupId, route } = input;
  if (isChronicleEntryReader(agentGroupId)) {
    return { ok: false, reason: `agent group '${agentGroupId}' reads Chronicle only and may not write` };
  }
  if (HOST_ONLY_CHRONICLE_WRITE_OPS.has(op)) {
    return { ok: false, reason: `chronicle write op '${op}' is host-only` };
  }
  if (agentGroupId === CHRONICLE_CHECK_ASSISTANT_GROUP_ID && !CHECK_ASSISTANT_WRITE_OPS.has(op)) {
    return { ok: false, reason: `the check assistant may only propose views; '${op}' is not open to it` };
  }
  const grant = CONTAINER_WRITE_GRANTS[op];
  if (!grant) return { ok: true };
  if (grant.groups !== 'any' && !grant.groups.includes(agentGroupId)) {
    return { ok: false, reason: `agent group '${agentGroupId}' may not call chronicle write op '${op}'` };
  }
  if (!grant.routes.includes(route)) {
    const via = route === 'bridge' ? 'the chronicle_write tool' : 'the outbound chronicle_command queue';
    return { ok: false, reason: `chronicle write op '${op}' is not accepted through ${via}` };
  }
  return { ok: true };
}

const CONTAINER_HIDDEN_TABLE = /\b(agent_traces\w*|chronicle_read_log)\b/i;
const CONTAINER_HIDDEN_READ_OPS: ReadonlySet<string> = new Set(['query-traces', 'query-run-activity']);

export const CHECK_ASSISTANT_THREAD_PREFIX = 'check:';

export function checkAssistantThread(requestId: number): string {
  return `${CHECK_ASSISTANT_THREAD_PREFIX}${requestId}`;
}

export function checkAssistantThreadRequest(threadId: string | null | undefined): number | null {
  const m = typeof threadId === 'string' ? /^check:([1-9][0-9]{0,11})$/.exec(threadId) : null;
  return m ? Number(m[1]) : null;
}

export function authorizeContainerRead(input: {
  op: string;
  argv: readonly string[];
  agentGroupId: string;
}): ChronicleAccessDecision {
  const { op, argv, agentGroupId } = input;
  if (isChronicleEntryReader(agentGroupId)) {
    if (!CHRONICLE_ENTRY_READ_OPS.has(op)) {
      return { ok: false, reason: `chronicle read op '${op}' is not open to entry groups` };
    }
  } else if (!CHRONICLE_SERVICE_GROUP_IDS.includes(agentGroupId)) {
    return { ok: false, reason: `agent group '${agentGroupId}' has no Chronicle access` };
  }
  if (CONTAINER_HIDDEN_READ_OPS.has(op)) {
    return { ok: false, reason: `chronicle read op '${op}' is host-only` };
  }
  if (op === 'query-sql' && CONTAINER_HIDDEN_TABLE.test(argv[0] ?? '')) {
    return { ok: false, reason: 'query-sql may not read agent_traces or chronicle_read_log' };
  }
  return { ok: true };
}
