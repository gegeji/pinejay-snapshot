import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GROUPS_DIR = path.join(os.tmpdir(), `nanoclaw-test-tool-mentions-${process.pid}`, 'groups');

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return { ...actual, GROUPS_DIR };
});

const { createAgentGroup } = await import('../../shared/db/agent-groups.js');
const { closeDb, initTestDb } = await import('../../shared/db/connection.js');
const { runMigrations } = await import('../../shared/db/migrations/index.js');
const { getRuntimeEvents } = await import('../../shared/db/runtime-events.js');
const { getCurrentGroupConfigRevisionId } = await import('../../shared/groups-host/config-revisions.js');
const { getGroupConfig } = await import('../../shared/groups-host/group-config.js');
const { seedGroupConfig } = await import('../../shared/groups-host/group-config-test-support.js');
const { composeGroupClaudeMd, installInstructionFragments } =
  await import('../../shared/groups-host/claude-md-compose.js');
const { builtInHostRegistrations } = await import('../extension-runtime/built-in-registrations.js');
const { installRegisteredEventKinds } = await import('../runtime-board/recovery-registry.js');
const { queryRuntimeBoardIssues } = await import('../runtime-board/query-issues.js');
const { reportInstructionToolGaps, resetInstructionToolGapState } = await import('./instruction-tool-mentions.js');

installRegisteredEventKinds(builtInHostRegistrations.eventKinds);

const GROUP = { id: 'grp_mentions', name: 'Mentions', folder: 'grp_mentions', created_at: '2026-11-20T00:00:00.000Z' };
const SCHEDULING_TOOLS = [
  'schedule_task',
  'list_tasks',
  'update_task',
  'cancel_task',
  'pause_task',
  'resume_task',
  'list_automation_blueprints',
  'schedule_from_blueprint',
  'suggest_automation',
  'list_suggested_jobs',
  'accept_suggested_job',
  'dismiss_suggested_job',
];

function check(now = Date.now()) {
  return reportInstructionToolGaps(GROUP.id, composeGroupClaudeMd(GROUP), { now: () => now });
}

function mentionEvents() {
  return getRuntimeEvents({
    agentGroupId: GROUP.id,
    kinds: ['group-config.tool-mention-gap', 'group-config.tool-mentions-matched'],
  }).reverse();
}

function mentionIssue() {
  return queryRuntimeBoardIssues(new URLSearchParams(), { allIssues: true }).issues.find(
    (issue) => issue.occurrences[0]?.kind === 'group-config.tool-mention-gap',
  );
}

beforeEach(() => {
  runMigrations(initTestDb());
  createAgentGroup(GROUP);
  resetInstructionToolGapState();
});

afterEach(() => {
  installInstructionFragments([]);
  closeDb();
  fs.rmSync(path.dirname(GROUPS_DIR), { recursive: true, force: true });
});

describe('instruction tool mentions', () => {
  it('reports the tools a composed instruction names but the explicit allowlist leaves out, once per change', () => {
    seedGroupConfig(GROUP.id, { mcpTools: ['list_tasks'] });

    const gaps = check();
    expect(gaps.map((gap) => gap.tool)).toContain('schedule_task');
    expect(gaps.map((gap) => gap.tool)).not.toContain('list_tasks');
    expect(gaps.find((gap) => gap.tool === 'schedule_task')?.fragments).toEqual(['module-scheduling.md']);

    check();
    const events = mentionEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'group-config.tool-mention-gap', severity: 'warn' });
    expect(JSON.parse(events[0].detail_json).missingTools).toEqual(
      SCHEDULING_TOOLS.filter((t) => t !== 'list_tasks').sort(),
    );

    const issue = mentionIssue();
    expect(issue).toMatchObject({ state: 'firing' });
    expect(issue?.title).toContain('schedule_task');
    expect(issue?.affectedAgentGroupIds).toEqual([GROUP.id]);
  });

  it('counts an extension instruction fragment that names a tool the allowlist leaves out', () => {
    installInstructionFragments([{ name: 'test-note', render: () => 'Set reminders with `schedule_task`.' }]);
    seedGroupConfig(GROUP.id, { mcpTools: ['send_message', 'send_file', 'add_reaction'] });

    expect(check()).toEqual([{ tool: 'schedule_task', fragments: ['test-note.md'] }]);
  });

  it('clears the problem at the next start once the allowlist covers every named tool', () => {
    seedGroupConfig(GROUP.id, { mcpTools: ['list_tasks'] });
    check();
    seedGroupConfig(GROUP.id, { mcpTools: SCHEDULING_TOOLS });

    expect(check()).toEqual([]);
    expect(mentionEvents().map((event) => event.kind)).toEqual([
      'group-config.tool-mention-gap',
      'group-config.tool-mentions-matched',
    ]);
    expect(mentionIssue()?.state).toBe('resolved');
  });

  it('clears a problem recorded before a Host restart', () => {
    seedGroupConfig(GROUP.id, { mcpTools: ['list_tasks'] });
    check();
    resetInstructionToolGapState();
    seedGroupConfig(GROUP.id, { mcpTools: SCHEDULING_TOOLS });

    check();
    expect(mentionEvents().at(-1)?.kind).toBe('group-config.tool-mentions-matched');
  });

  it('stays silent for a group without an explicit allowlist and for one whose instructions agree', () => {
    seedGroupConfig(GROUP.id, { effort: 'high' });
    expect(check()).toEqual([]);
    seedGroupConfig(GROUP.id, { mcpTools: SCHEDULING_TOOLS });
    expect(check()).toEqual([]);

    expect(mentionEvents()).toEqual([]);
    expect(mentionIssue()).toBeUndefined();
  });

  it('saves an allowlist that leaves named tools out and never writes the group configuration', () => {
    seedGroupConfig(GROUP.id, { mcpTools: ['list_tasks'] });
    const revision = getCurrentGroupConfigRevisionId(GROUP.id);
    const before = getGroupConfig(GROUP.id);

    check();
    check(Date.now() + 2 * 24 * 60 * 60_000);

    expect(getCurrentGroupConfigRevisionId(GROUP.id)).toBe(revision);
    expect(getGroupConfig(GROUP.id)).toEqual(before);
    expect(before?.mcpTools).toEqual(['list_tasks']);
  });
});
