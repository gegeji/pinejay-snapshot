import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from './connection.js';
import { AGENT_GROUP_DIRECT_REFERRERS, createAgentGroup, deleteAgentGroupCascade } from './agent-groups.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

const TS = '2026-07-01T00:00:00.000Z';

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => closeDb());

function makeGroup(id: string, name: string, folder: string): void {
  createAgentGroup({ id, name, folder, created_at: TS });
}

function makeMessagingGroup(id: string): void {
  getDb()
    .prepare(
      'INSERT INTO messaging_groups (id, channel_type, platform_id, unknown_sender_policy, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, 'tg', `plat-${id}`, 'strict', TS);
}

function makeUser(id: string): void {
  getDb().prepare('INSERT INTO users (id, kind, created_at) VALUES (?, ?, ?)').run(id, 'tg', TS);
}

function seedFullGroup(groupId: string, mgId: string, userId: string): void {
  const db = getDb();
  makeGroup(groupId, `Grp ${groupId}`, `folder_${groupId}`);
  makeMessagingGroup(mgId);
  makeUser(userId);

  db.prepare('INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
    `lc-${groupId}`,
    'chan',
    'front',
    groupId,
    TS,
  );
  db.prepare(
    'INSERT INTO logical_channel_bindings (id, logical_channel_id, channel_type, platform_id, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(`lcb-${groupId}`, `lc-${groupId}`, 'tg', `bind-${groupId}`, TS);

  db.prepare(
    'INSERT INTO sessions (id, agent_group_id, logical_channel_id, status, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(`sess-${groupId}`, groupId, `lc-${groupId}`, 'active', TS);
  db.prepare(
    'INSERT INTO pending_questions (question_id, session_id, message_out_id, title, options_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(`pq-${groupId}`, `sess-${groupId}`, 'mo-1', 'q?', '[]', TS);
  db.prepare(
    'INSERT INTO pending_approvals (approval_id, session_id, request_id, action, payload, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(`pa-sess-${groupId}`, `sess-${groupId}`, 'req-1', 'install_packages', '{}', null, TS);
  db.prepare(
    'INSERT INTO pending_approvals (approval_id, session_id, request_id, action, payload, agent_group_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(`pa-grp-${groupId}`, null, 'req-2', 'add_mcp_server', '{}', groupId, TS);

  db.prepare(
    'INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, created_at) VALUES (?, ?, ?, ?)',
  ).run(`mga-${groupId}`, mgId, groupId, TS);
  db.prepare(
    "INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at) VALUES (?, ?, 'channel', ?, ?)",
  ).run(groupId, 'parent', mgId, TS);
  db.prepare('INSERT INTO user_roles (user_id, role, agent_group_id, granted_at) VALUES (?, ?, ?, ?)').run(
    userId,
    'admin',
    groupId,
    TS,
  );
  db.prepare('INSERT INTO agent_group_members (user_id, agent_group_id, added_at) VALUES (?, ?, ?)').run(
    userId,
    groupId,
    TS,
  );

  db.prepare(
    'INSERT INTO pending_sender_approvals (id, messaging_group_id, agent_group_id, sender_identity, original_message, approver_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(`psa-${groupId}`, mgId, groupId, 'tg:99', '{}', userId, TS);
  db.prepare(
    'INSERT INTO pending_channel_approvals (messaging_group_id, agent_group_id, original_message, approver_user_id, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(mgId, groupId, '{}', userId, TS);

  db.prepare(
    `INSERT INTO learning_frontiers
       (course_key, learner_key, adapter_id, adapter_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(`lc-${groupId}`, userId, 'test-domain', '1', TS, TS);
  db.prepare(
    `INSERT INTO learning_courses
       (course_key, learner_key, created_at, updated_at)
     VALUES (?, ?, ?, ?)`,
  ).run(`lc-${groupId}`, userId, TS, TS);
  db.prepare(
    `INSERT INTO learning_course_revisions
       (id, operation_id, course_key, learner_key, course_version, action,
        from_status, to_status, snapshot_json, created_at)
     VALUES (?, ?, ?, ?, 0, 'created', NULL, 'planning', '{}', ?)`,
  ).run(`lcr-${groupId}`, `lcop-${groupId}`, `lc-${groupId}`, userId, TS);
  db.prepare(
    `INSERT INTO learning_activities
       (id, course_key, learner_key, agent_group_id, session_id, message_out_id,
        move, manifest_json, frontier_version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `la-${groupId}`,
    `lc-${groupId}`,
    userId,
    groupId,
    `sess-${groupId}`,
    `mo-learning-${groupId}`,
    'predict',
    '{}',
    0,
    TS,
  );
  db.prepare(
    `INSERT INTO learning_actions
       (token, activity_id, action_key, label, selected_label, value_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(`lat-${groupId}`, `la-${groupId}`, 'answer', 'Answer', 'Answered', 'true');
  db.prepare(
    `INSERT INTO learning_evidence
       (id, course_key, learner_key, activity_id, move, response_json,
        frontier_version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(`le-${groupId}`, `lc-${groupId}`, userId, `la-${groupId}`, 'predict', 'true', 0, TS);
  db.prepare(
    `INSERT INTO learning_handoffs
       (id, course_key, learner_key, agent_group_id, session_id, message_out_id,
        frontier_version, episode_version, continuation_mode, auto_remaining, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'manual', 0, ?)`,
  ).run(`lh-${groupId}`, `lc-${groupId}`, userId, groupId, `sess-${groupId}`, `mo-handoff-${groupId}`, TS);
  db.prepare(
    `INSERT INTO learning_handoff_actions
       (token, handoff_id, action_key, label, selected_label)
     VALUES (?, ?, 'continue', 'Continue', 'Continued')`,
  ).run(`lht-${groupId}`, `lh-${groupId}`);
}

function count(sql: string, ...params: unknown[]): number {
  const row = getDb()
    .prepare(sql)
    .get(...params) as { c: number };
  return row.c;
}

describe('deleteAgentGroupCascade', () => {
  it('removes the group and every referrer row FK-clean, leaving other groups untouched', () => {
    seedFullGroup('gdel', 'mg-del', 'u-del');
    seedFullGroup('gkeep', 'mg-keep', 'u-keep');
    getDb()
      .prepare(
        "INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at) VALUES (?, ?, 'agent', ?, ?)",
      )
      .run('gkeep', 'child', 'gdel', TS);

    deleteAgentGroupCascade('gdel');

    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', 'gdel')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM sessions WHERE agent_group_id = ?', 'gdel')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM logical_channels WHERE agent_group_id = ?', 'gdel')).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM logical_channel_bindings WHERE id = 'lcb-gdel'")).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE agent_group_id = ?', 'gdel')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM agent_destinations WHERE agent_group_id = ?', 'gdel')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM user_roles WHERE agent_group_id = ?', 'gdel')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM agent_group_members WHERE agent_group_id = ?', 'gdel')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM pending_sender_approvals WHERE agent_group_id = ?', 'gdel')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM pending_channel_approvals WHERE agent_group_id = ?', 'gdel')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM learning_activities WHERE agent_group_id = ?', 'gdel')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM learning_handoffs WHERE agent_group_id = ?', 'gdel')).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM learning_handoff_actions WHERE handoff_id = 'lh-gdel'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM learning_actions WHERE activity_id = 'la-gdel'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM learning_evidence WHERE course_key = 'lc-gdel'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM learning_frontiers WHERE course_key = 'lc-gdel'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM learning_courses WHERE course_key = 'lc-gdel'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM learning_course_revisions WHERE course_key = 'lc-gdel'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM pending_questions WHERE question_id = 'pq-gdel'")).toBe(0);
    expect(
      count("SELECT COUNT(*) AS c FROM pending_approvals WHERE approval_id IN ('pa-sess-gdel','pa-grp-gdel')"),
    ).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM agent_destinations WHERE target_type='agent' AND target_id='gdel'")).toBe(
      0,
    );

    expect(getDb().prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', 'gkeep')).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM sessions WHERE agent_group_id = ?', 'gkeep')).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE agent_group_id = ?', 'gkeep')).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM learning_activities WHERE agent_group_id = ?', 'gkeep')).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM learning_handoffs WHERE agent_group_id = ?', 'gkeep')).toBe(1);
    expect(count("SELECT COUNT(*) AS c FROM learning_evidence WHERE course_key = 'lc-gkeep'")).toBe(1);
    expect(count("SELECT COUNT(*) AS c FROM learning_frontiers WHERE course_key = 'lc-gkeep'")).toBe(1);
    expect(count("SELECT COUNT(*) AS c FROM learning_courses WHERE course_key = 'lc-gkeep'")).toBe(1);
    expect(count("SELECT COUNT(*) AS c FROM learning_course_revisions WHERE course_key = 'lc-gkeep'")).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM agent_destinations WHERE agent_group_id = ?', 'gkeep')).toBe(1);
  });

  it('a bare group with no referrers deletes cleanly', () => {
    makeGroup('bare', 'Bare', 'bare');
    deleteAgentGroupCascade('bare');
    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', 'bare')).toBe(0);
    expect(getDb().prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('rolls back the ENTIRE cascade if the final delete throws (single-transaction, guardrail #4)', () => {
    seedFullGroup('grb', 'mg-rb', 'u-rb');
    const db = getDb();
    db.exec('CREATE TABLE _rollback_probe (id TEXT PRIMARY KEY, agent_group_id TEXT REFERENCES agent_groups(id))');
    db.prepare('INSERT INTO _rollback_probe (id, agent_group_id) VALUES (?, ?)').run('probe-1', 'grb');

    expect(() => deleteAgentGroupCascade('grb')).toThrow();

    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', 'grb')).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM sessions WHERE agent_group_id = ?', 'grb')).toBe(1);
    expect(count("SELECT COUNT(*) AS c FROM pending_questions WHERE question_id = 'pq-grb'")).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE agent_group_id = ?', 'grb')).toBe(1);
  });

  it('drift-guard: AGENT_GROUP_DIRECT_REFERRERS equals the live PRAGMA referrer set (minus the auto-cascade)', () => {
    const db = getDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
    const liveReferrers = new Set<string>();
    for (const t of tables) {
      const fks = db.prepare(`PRAGMA foreign_key_list(${t.name})`).all() as Array<{ table: string; on_delete: string }>;
      for (const fk of fks) {
        if (fk.table === 'agent_groups' && fk.on_delete !== 'CASCADE') liveReferrers.add(t.name);
      }
    }
    expect([...liveReferrers].sort()).toEqual([...AGENT_GROUP_DIRECT_REFERRERS].sort());
  });
});
