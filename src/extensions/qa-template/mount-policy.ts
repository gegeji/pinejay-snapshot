import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { KnowledgeBaseMountScope } from '../../shared/contracts/host-install.js';
import type { AdditionalMountConfig } from '../../core/container/container-config.js';
import { getAllAgentGroups } from '../../shared/db/agent-groups.js';
import { getCurrentGroupConfigRevisionId } from '../../shared/groups-host/config-revisions.js';
import { normalizeStoredGroupConfig } from '../../shared/groups-host/group-config-contract.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { saveGroupConfig } from '../../shared/groups-host/group-config-save.js';
import { log } from '../../shared/log.js';
import { qaTemplateHost } from './host-context.js';
import type { AgentGroup } from '../../shared/types.js';

export type KnowledgeBaseTemplateKind = 'book' | 'course';

export const EPUB_LANGUAGE_SUBTREES = ['epub', 'language'] as const;

const RETIRED_KNOWLEDGE_BASE_SUBTREES = ['talk'] as const;

export function knowledgeBaseMountsFor(
  kind: KnowledgeBaseTemplateKind,
  kbPath: string,
  scope: KnowledgeBaseMountScope,
): AdditionalMountConfig[] {
  if (scope === 'epub-language') {
    return EPUB_LANGUAGE_SUBTREES.map((subtree) => ({
      hostPath: path.join(kbPath, subtree),
      containerPath: `kb/${subtree}`,
      readonly: kind !== 'book',
    }));
  }

  const mounts: AdditionalMountConfig[] = [{ hostPath: kbPath, containerPath: 'kb', readonly: true }];
  if (kind === 'book') {
    mounts.push(
      { hostPath: path.join(kbPath, 'epub'), containerPath: 'kb/epub', readonly: false },
      { hostPath: path.join(kbPath, 'language'), containerPath: 'kb/language', readonly: false },
    );
  }
  return mounts;
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function isKnowledgeBaseMount(mount: AdditionalMountConfig, kbPath: string): boolean {
  return isWithin(path.resolve(kbPath), path.resolve(mount.hostPath));
}

export function filterKnowledgeBaseMounts(
  mounts: AdditionalMountConfig[],
  kbPath: string,
  scope: KnowledgeBaseMountScope,
): AdditionalMountConfig[] {
  if (scope === 'full') return mounts;
  const kept = EPUB_LANGUAGE_SUBTREES.map((subtree) => path.join(path.resolve(kbPath), subtree));
  return mounts.filter(
    (mount) =>
      !isKnowledgeBaseMount(mount, kbPath) || kept.some((root) => isWithin(root, path.resolve(mount.hostPath))),
  );
}

export function templateKindForGroupId(groupId: string): KnowledgeBaseTemplateKind | null {
  if (groupId.startsWith('course_')) return 'course';
  if (groupId.startsWith('qa_book_')) return 'book';
  return null;
}

export function computeGroupMounts(input: {
  groupId: string;
  existingMounts: AdditionalMountConfig[];
  kbPath: string;
  scope: KnowledgeBaseMountScope;
}): AdditionalMountConfig[] {
  const kind = templateKindForGroupId(input.groupId);
  const requiredMounts = kind ? knowledgeBaseMountsFor(kind, input.kbPath, input.scope) : [];
  const retired = RETIRED_KNOWLEDGE_BASE_SUBTREES.map((subtree) => path.join(path.resolve(input.kbPath), subtree));
  const otherMounts = filterKnowledgeBaseMounts(input.existingMounts, input.kbPath, input.scope).filter(
    (mount) =>
      !requiredMounts.some((required) => required.containerPath === mount.containerPath) &&
      !retired.some((root) => isWithin(root, path.resolve(mount.hostPath))),
  );
  return [...requiredMounts, ...otherMounts];
}

export function ensureQaKnowledgeBaseMounts(agentGroupId: string, kind: KnowledgeBaseTemplateKind): boolean {
  const current = getGroupConfig(agentGroupId) ?? normalizeStoredGroupConfig({});

  const install = qaTemplateHost.get();
  const kbPath = install.knowledgeBasePath();
  if (!kbPath) throw new Error('MyKnowledgeBase path is required for Book and Course agent mounts');
  const scope = install.knowledgeBaseMountScope();
  for (const mount of knowledgeBaseMountsFor(kind, kbPath, scope)) {
    if (mount.readonly === false || scope === 'epub-language') {
      fs.mkdirSync(mount.hostPath, { recursive: true });
    }
  }

  const nextMounts = computeGroupMounts({
    groupId: agentGroupId,
    existingMounts: current.additionalMounts,
    kbPath,
    scope,
  });
  const same = (mounts: AdditionalMountConfig[]) => JSON.stringify(mounts) === JSON.stringify(nextMounts);
  if (same(current.additionalMounts)) return false;

  saveGroupConfig({
    agentGroupId,
    patch: { additionalMounts: nextMounts },
    actor: 'host',
    source: 'knowledge-base-mount-policy',
    reason: `${kind} template knowledge-base mounts (${scope} scope)`,
    operationId: `knowledge-base-mount-policy:${agentGroupId}:${crypto.randomUUID()}`,
    expectedRevisionId: getCurrentGroupConfigRevisionId(agentGroupId),
  });
  return true;
}

export function ensureMandatoryKnowledgeBaseMounts(group: Pick<AgentGroup, 'id'>): boolean {
  const kind = templateKindForGroupId(group.id);
  if (!kind) return false;
  return ensureQaKnowledgeBaseMounts(group.id, kind);
}

export function reconcileMandatoryKnowledgeBaseMounts(): {
  groupCount: number;
  repairedCount: number;
  failedCount: number;
} {
  const templateGroups = getAllAgentGroups().filter((group) => templateKindForGroupId(group.id) !== null);
  let repairedCount = 0;
  let failedCount = 0;
  for (const group of templateGroups) {
    try {
      if (ensureMandatoryKnowledgeBaseMounts(group)) repairedCount += 1;
    } catch (err) {
      failedCount += 1;
      log.error('Knowledge-base mount repair failed for a template group', {
        agentGroupId: group.id,
        err,
        stack: err instanceof Error ? err.stack : undefined,
      });
    }
  }
  return { groupCount: templateGroups.length, repairedCount, failedCount };
}
