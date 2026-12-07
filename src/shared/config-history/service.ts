import fs from 'node:fs';
import path from 'node:path';

import { getAllAgentGroups } from '../db/agent-groups.js';
import { log } from '../log.js';
import type { AgentGroup } from '../types.js';

import { describeFindings, scanForCredentials } from './credential-scan.js';
import { instructionSourcePath } from './group-paths.js';
import { findUnrecordedChanges, recordInstructionSnapshot, type RecordResult } from './recorder.js';
import { defaultHistoryDir, ensureHistoryStore } from './store.js';

let historyDir: string | null = null;

export function installInstructionHistory(dir: string = defaultHistoryDir()): void {
  historyDir = dir;
}

export function _testOnly_resetInstructionHistory(): void {
  historyDir = null;
}

function recordSafely(source: string, summary: string, groups: readonly AgentGroup[], sessionIds: string[]): void {
  if (!historyDir) return;
  if (groups.length === 0) return;
  try {
    const result = recordInstructionSnapshot({ gitDir: historyDir, groups, source, summary, sessionIds });
    reportResult(source, result);
  } catch (err) {
    log.warn('instruction history: recording failed (files unaffected)', { source, err });
  }
}

function reportResult(source: string, result: RecordResult): void {
  if (result.commit?.changed) {
    log.info('instruction history: recorded', {
      source,
      commit: result.commit.commit.slice(0, 12),
      files: result.recorded.length,
    });
  }
  for (const skip of result.skipped) {
    log.warn('instruction history: file skipped', {
      groupId: skip.groupId,
      relativePath: skip.relativePath,
      reason: skip.reason,
    });
  }
}

export function recoverInstructionHistoryAtStartup(): void {
  if (!historyDir) return;
  try {
    ensureHistoryStore(historyDir);
    const groups = getAllAgentGroups();
    const changed = findUnrecordedChanges(historyDir, groups);
    if (changed.length === 0) return;
    const affected = [...new Set(changed.map((c) => c.group.id))];
    log.warn('instruction history: unrecorded changes found at startup', {
      files: changed.length,
      groups: affected,
    });
    recordSafely('recovered', `startup recovery: ${changed.length} unrecorded file(s)`, groups, []);
  } catch (err) {
    log.warn('instruction history: startup recovery failed', { err });
  }
}

export function recordAfterSession(group: AgentGroup, sessionId: string): void {
  recordSafely('session', `session ${sessionId} completed`, [group], [sessionId]);
}

export function recordAfterGroupCreated(group: AgentGroup): void {
  recordSafely('group-created', `group ${group.id} created`, [group], []);
}

export function recordAfterApprovedWrite(group: AgentGroup, sessionId: string | null): void {
  recordSafely('approved-write', `approved write applied to ${group.id}`, [group], sessionId ? [sessionId] : []);
}

export function snapshotInstructions(groupId?: string): RecordResult | null {
  if (!historyDir) throw new Error('Instruction history is not installed');
  const all = getAllAgentGroups();
  const groups = groupId ? all.filter((g) => g.id === groupId) : all;
  if (groupId && groups.length === 0) {
    throw new Error(`No agent group with id ${groupId}`);
  }
  const result = recordInstructionSnapshot({
    gitDir: historyDir,
    groups,
    source: 'operator-snapshot',
    summary: groupId ? `operator snapshot of ${groupId}` : 'operator snapshot of all groups',
    sessionIds: [],
  });
  reportResult('operator-snapshot', result);
  return result;
}

export const SETTABLE_INSTRUCTION_FILES = {
  local: '.agent-instructions/CLAUDE.local.md',
  static: '.agent-instructions/CLAUDE.static.md',
} as const;

export interface SetInstructionsResult {
  groupId: string;
  relativePath: string;
  beforeCommit: string | null;
  afterCommit: string | null;
  bytes: number;
}

export function setGroupInstructions(
  groupId: string,
  which: keyof typeof SETTABLE_INSTRUCTION_FILES,
  content: string,
): SetInstructionsResult {
  if (!historyDir) throw new Error('Instruction history is not installed');
  const group = getAllAgentGroups().find((g) => g.id === groupId);
  if (!group) throw new Error(`No agent group with id ${groupId}`);
  const relativePath = SETTABLE_INSTRUCTION_FILES[which];
  if (!relativePath) throw new Error(`Unknown instruction file: ${String(which)}`);
  const findings = scanForCredentials(content);
  if (findings.length > 0) {
    throw new Error(`Refused: the new text looks like it contains a credential (${describeFindings(findings)})`);
  }
  const target = instructionSourcePath(group, relativePath);
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) throw new Error(`Refused: ${relativePath} is a symbolic link`);
  if (existing && !existing.isFile()) throw new Error(`Refused: ${relativePath} is not a regular file`);

  ensureHistoryStore(historyDir);
  const before = recordInstructionSnapshot({
    gitDir: historyDir,
    groups: [group],
    source: 'operator-set-before',
    summary: `${groupId} ${relativePath} before operator write`,
    sessionIds: [],
  });
  const beforeSkip = before.skipped.find((s) => s.relativePath === relativePath);
  if (beforeSkip) throw new Error(`Refused: the current file could not be recorded first (${beforeSkip.reason})`);

  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o644 });
  try {
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }

  const after = recordInstructionSnapshot({
    gitDir: historyDir,
    groups: [group],
    source: 'operator-set',
    summary: `${groupId} ${relativePath} written by operator`,
    sessionIds: [],
  });
  reportResult('operator-set', after);
  return {
    groupId,
    relativePath,
    beforeCommit: before.commit?.changed ? before.commit.commit : null,
    afterCommit: after.commit?.changed ? after.commit.commit : null,
    bytes: Buffer.byteLength(content, 'utf8'),
  };
}
