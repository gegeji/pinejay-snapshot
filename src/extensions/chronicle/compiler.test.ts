import Database from 'better-sqlite3';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { seedGroupConfig } from '../../shared/groups-host/group-config-test-support.js';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: `/tmp/nanoclaw-compiler-test-${process.pid}` };
});

import { closeDb } from '../../shared/db/index.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { inboundDbPath } from '../../core/session/session-manager.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { bindChronicleHost, chronicleConfig } from './host.js';
import {
  bootstrapChronicleCompilerGroup,
  bootstrapChronicleCompilerTasks,
  CHRONICLE_COMPILER_GROUP_ID,
  CHRONICLE_COMPILER_TASK_ID,
  CHRONICLE_COMPILER_PROMPT,
  LEGACY_CHRONICLE_COMPILER_PROMPT,
} from './compiler.js';
import { CHRONICLE_CLAUDE_MODEL, CHRONICLE_SCHEDULED_MODEL } from './scheduled-model.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TEST_DIR = `/tmp/nanoclaw-compiler-test-${process.pid}`;

beforeEach(() => {
  bindChronicleHost(createHostCapabilities());
  chronicleConfig.set({ install: hostInstall, settings: hostExtensionSettings });
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('bootstrapChronicleCompilerGroup', () => {
  it('registers the group and pins the scheduled-backend model, idempotently', () => {
    expect(getAgentGroup(CHRONICLE_COMPILER_GROUP_ID)).toBeFalsy();
    bootstrapChronicleCompilerGroup();
    bootstrapChronicleCompilerGroup();
    expect(getAgentGroup(CHRONICLE_COMPILER_GROUP_ID)?.name).toBe('编纂官');
    expect(getGroupConfig(CHRONICLE_COMPILER_GROUP_ID)!.runtimeRoutes).toMatchObject({
      routes: {
        primary: { channel: 'codex-oauth', model: CHRONICLE_SCHEDULED_MODEL },
        'claude-session': { channel: 'claude-oauth', model: CHRONICLE_CLAUDE_MODEL },
      },
    });
  });
});

describe('fixed Chronicle backend routes at startup', () => {
  const groups = [['编纂官', CHRONICLE_COMPILER_GROUP_ID, bootstrapChronicleCompilerGroup]] as const;

  function routes(groupId: string) {
    return structuredClone(getGroupConfig(groupId)!.runtimeRoutes!);
  }

  it.each(groups)('%s keeps an operator-changed claude-session route', (_name, groupId, bootstrap) => {
    bootstrap();
    const changed = routes(groupId);
    changed.routes['claude-session'] = {
      channel: 'claude-api-key',
      model: 'auto',
      outlet: 'magpie',
    };
    seedGroupConfig(groupId, { runtimeRoutes: changed });

    bootstrap();

    expect(routes(groupId).routes['claude-session']).toEqual({
      channel: 'claude-api-key',
      model: 'auto',
      outlet: 'magpie',
    });
  });

  it.each(groups)('%s puts a changed primary model back on the scheduled pin', (_name, groupId, bootstrap) => {
    bootstrap();
    const changed = routes(groupId);
    changed.routes.primary = { ...changed.routes.primary, model: 'gpt-6.1-sol' };
    seedGroupConfig(groupId, { runtimeRoutes: changed });

    bootstrap();

    expect(routes(groupId).routes.primary).toMatchObject({ channel: 'codex-oauth', model: CHRONICLE_SCHEDULED_MODEL });
  });
});

describe('bootstrapChronicleCompilerTasks', () => {
  it.each(['pending', 'paused', 'processing'])(
    'migrates only queued legacy prompts while preserving %s task metadata',
    (status) => {
      const sid = bootstrapChronicleCompilerTasks()!;
      const db = new Database(inboundDbPath(CHRONICLE_COMPILER_GROUP_ID, sid));
      try {
        const content = JSON.stringify({
          prompt: LEGACY_CHRONICLE_COMPILER_PROMPT,
          script: null,
          suppress_result_text: true,
          retained: { value: 7 },
        });
        db.prepare('UPDATE messages_in SET status = ?, content = ? WHERE id = ?').run(
          status,
          content,
          CHRONICLE_COMPILER_TASK_ID,
        );
        const before = db.prepare('SELECT * FROM messages_in WHERE id = ?').get(CHRONICLE_COMPILER_TASK_ID) as Record<
          string,
          unknown
        >;
        bootstrapChronicleCompilerTasks();
        bootstrapChronicleCompilerTasks();
        const after = db.prepare('SELECT * FROM messages_in WHERE id = ?').get(CHRONICLE_COMPILER_TASK_ID) as Record<
          string,
          unknown
        >;
        expect({ ...after, content: before.content }).toEqual(before);
        expect(JSON.parse(after.content as string)).toEqual({
          ...JSON.parse(content),
          prompt: status === 'processing' ? LEGACY_CHRONICLE_COMPILER_PROMPT : CHRONICLE_COMPILER_PROMPT,
        });
      } finally {
        db.close();
      }
    },
  );

  it('seeds the series in the backend session even while an isolated run is active, and retires copies in runs', () => {
    const host = createHostCapabilities();
    const backend = bootstrapChronicleCompilerTasks()!;
    const run = host.agent.runTask(CHRONICLE_COMPILER_GROUP_ID, {
      session: { kind: 'isolated-run', runKey: 'member-review-x' },
      id: 'member-review-x',
      prompt: 'p',
      processAfter: '2026-11-09T08:00:00.000Z',
      dedupe: 'task-id',
    });
    host.agent.runTask(CHRONICLE_COMPILER_GROUP_ID, {
      session: { kind: 'session', sessionId: run.sessionId },
      id: CHRONICLE_COMPILER_TASK_ID,
      prompt: CHRONICLE_COMPILER_PROMPT,
      processAfter: '2026-11-09T08:00:00.000Z',
      recurrence: '0 */2 * * *',
      dedupe: 'live-series',
    });

    expect(bootstrapChronicleCompilerTasks()).toBe(backend);

    const rowOf = (sessionId: string) => {
      const db = new Database(inboundDbPath(CHRONICLE_COMPILER_GROUP_ID, sessionId), { readonly: true });
      try {
        return db.prepare('SELECT status, recurrence FROM messages_in WHERE id = ?').get(CHRONICLE_COMPILER_TASK_ID) as
          { status: string; recurrence: string | null } | undefined;
      } finally {
        db.close();
      }
    };
    expect(rowOf(run.sessionId)).toEqual({ status: 'completed', recurrence: null });
    expect(rowOf(backend)).toEqual({ status: 'pending', recurrence: '0 */2 * * *' });
  });

  it('seeds one recurring compile task in the backend session (idempotent, suppressed, NULL routing)', () => {
    const sid1 = bootstrapChronicleCompilerTasks();
    const sid2 = bootstrapChronicleCompilerTasks();
    expect(sid1).toBeTruthy();
    expect(sid1).toBe(sid2);

    const db = new Database(inboundDbPath(CHRONICLE_COMPILER_GROUP_ID, sid1!));
    const rows = db
      .prepare(
        `SELECT id, recurrence, series_id, channel_type, platform_id, content FROM messages_in WHERE kind='task'`,
      )
      .all() as Array<{
      id: string;
      recurrence: string;
      series_id: string;
      channel_type: string | null;
      platform_id: string | null;
      content: string;
    }>;
    db.close();

    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(CHRONICLE_COMPILER_TASK_ID);
    expect(rows[0].recurrence).toBe('0 */2 * * *');
    expect(rows[0].channel_type).toBeNull();
    expect(rows[0].platform_id).toBeNull();
    const content = JSON.parse(rows[0].content);
    expect(content.suppress_result_text).toBe(true);
    expect(content.prompt).toContain('RECORDING.md');
    expect(content.prompt).toContain('chronicle_query(op="query-fragment-batches", argv=["8"])');
    expect(content.prompt).toContain('未处理部分保留原状态');
    expect(content.prompt).toContain('工具失败或未执行步骤时明确报告未完成');
  });
});
