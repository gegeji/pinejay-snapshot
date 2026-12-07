import fs from 'node:fs';

import type { AgentGroup } from '../types.js';

import { classifyInstructionPath, GROUP_INSTRUCTION_FILES } from './allowlist.js';
import { describeFindings, scanForCredentials } from './credential-scan.js';
import { instructionHistoryPath, instructionSourcePath } from './group-paths.js';
import { commitHistoryEntries, readHistoryEntry, type CommitResult, type HistoryEntry } from './store.js';

export interface SkippedFile {
  groupId: string;
  relativePath: string;
  reason: string;
}

export interface RecordResult {
  commit: CommitResult | null;
  recorded: Array<{ groupId: string; relativePath: string }>;
  skipped: SkippedFile[];
}

export interface RecordOptions {
  gitDir: string;
  groups: readonly AgentGroup[];
  source: string;
  sessionIds?: readonly string[];
  summary: string;
  approvedExtras?: Record<string, readonly string[]>;
}

export function recordInstructionSnapshot(options: RecordOptions): RecordResult {
  const entries: HistoryEntry[] = [];
  const recorded: RecordResult['recorded'] = [];
  const skipped: SkippedFile[] = [];

  for (const group of options.groups) {
    const extras = options.approvedExtras?.[group.id] ?? [];
    for (const relativePath of [...GROUP_INSTRUCTION_FILES, ...extras]) {
      const decision = classifyInstructionPath(relativePath, extras);
      if (!decision.allowed) {
        skipped.push({ groupId: group.id, relativePath, reason: decision.reason });
        continue;
      }

      const sourcePath = instructionSourcePath(group, relativePath);
      let content: Buffer;
      try {
        content = fs.readFileSync(sourcePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        skipped.push({ groupId: group.id, relativePath, reason: `unreadable: ${String(error)}` });
        continue;
      }

      const findings = scanForCredentials(content.toString('utf8'));
      if (findings.length > 0) {
        skipped.push({
          groupId: group.id,
          relativePath,
          reason: `credential scan: ${describeFindings(findings)}`,
        });
        continue;
      }

      entries.push({ historyPath: instructionHistoryPath(group, relativePath), content });
      recorded.push({ groupId: group.id, relativePath });
    }
  }

  if (entries.length === 0) return { commit: null, recorded, skipped };

  const commit = commitHistoryEntries(options.gitDir, entries, {
    source: options.source,
    sessionIds: options.sessionIds ?? [],
    summary: options.summary,
  });
  return { commit, recorded, skipped };
}

export function findUnrecordedChanges(
  gitDir: string,
  groups: readonly AgentGroup[],
  approvedExtras: Record<string, readonly string[]> = {},
): Array<{ group: AgentGroup; relativePath: string }> {
  const changed: Array<{ group: AgentGroup; relativePath: string }> = [];
  for (const group of groups) {
    const extras = approvedExtras[group.id] ?? [];
    for (const relativePath of [...GROUP_INSTRUCTION_FILES, ...extras]) {
      if (!classifyInstructionPath(relativePath, extras).allowed) continue;
      let current: Buffer;
      try {
        current = fs.readFileSync(instructionSourcePath(group, relativePath));
      } catch {
        continue;
      }
      const recordedBytes = readHistoryEntry(gitDir, instructionHistoryPath(group, relativePath));
      if (recordedBytes === null || !recordedBytes.equals(current)) {
        changed.push({ group, relativePath });
      }
    }
  }
  return changed;
}
