import fs from 'node:fs';
import path from 'node:path';

import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import {
  createLogicalChannel,
  getLogicalChannel,
  getLogicalChannelBinding,
  logicalChannelHasDifferentTelegramTopicBinding,
  upsertLogicalChannelBinding,
} from '../../shared/db/logical-channels.js';
import {
  ensureInstructionsDir,
  instructionFilePath,
  STATIC_INSTRUCTIONS_FILE,
} from '../../shared/groups-host/agent-instruction-files.js';
import { initGroupFilesystem } from '../../shared/groups-host/group-init.js';
import { materializeNewGroupRuntime } from '../../shared/groups-host/group-provision.js';
import { log } from '../../shared/log.js';
import { loadLearningDomainAdapter } from '../learning/adapter.js';
import { ensureLearningCourse } from '../learning/course.js';
import type { AgentGroup } from '../../shared/types.js';
import { qaTemplateHost } from './host-context.js';
import { ensureQaKnowledgeBaseMounts } from './mount-policy.js';

export type QaTemplateKind = 'book' | 'generic' | 'course';

const PENDING_COURSE_PURPOSE =
  'Not yet registered — the learner must define and explicitly confirm the course purpose before teaching begins.';

export interface CreateQaTemplateInstanceInput {
  kind?: QaTemplateKind;
  name?: string;
  slug?: string;
  thread: string;
  now?: Date;
  allowRebind?: boolean;
}

export interface CreateQaTemplateInstanceResult {
  agentGroupId: string;
  logicalChannelId: string;
  folder: string;
  bindingId: string;
  created: boolean;
}

export interface QaReadingArtifactHandoffResult {
  filesCopied: number;
  directoriesCreated: number;
  existingTargetsPreserved: number;
  symlinksSkipped: number;
}

export function parseTelegramThread(thread: string): {
  channelType: 'telegram';
  platformId: string;
  threadId: string;
  topicId: string;
} {
  const match = /^telegram:(-?\d+):(\d+)$/.exec(thread);
  if (!match) {
    throw new Error('thread must look like telegram:-1000000000001:388');
  }
  return {
    channelType: 'telegram',
    platformId: `telegram:${match[1]}`,
    threadId: thread,
    topicId: match[2],
  };
}

export function createQaTemplateInstance(input: CreateQaTemplateInstanceInput): CreateQaTemplateInstanceResult {
  const kind = input.kind ?? 'book';
  if (kind !== 'book' && kind !== 'generic' && kind !== 'course') {
    throw new Error(`unsupported QA template kind: ${kind}`);
  }

  const parsed = parseTelegramThread(input.thread);
  const displayName = (input.name?.trim() || `Topic ${parsed.topicId}`).trim();
  const slug = input.slug?.trim() || slugify(displayName) || `topic_${parsed.topicId}`;
  const id = kind === 'course' ? `course_${slug}` : `qa_${kind}_${slug}`;
  const title = titleForKind(kind, displayName);
  const now = (input.now ?? new Date()).toISOString();

  const existingBinding = getLogicalChannelBinding(parsed.channelType, parsed.platformId, parsed.threadId);
  if (existingBinding && existingBinding.logical_channel_id !== id && !input.allowRebind) {
    throw new Error(`Telegram topic is already bound to ${existingBinding.logical_channel_id}`);
  }

  if (logicalChannelHasDifferentTelegramTopicBinding(id, parsed.channelType, parsed.platformId, parsed.threadId)) {
    throw new Error(`${id} is already bound to another Telegram topic in ${parsed.platformId}`);
  }

  const existingGroup = getAgentGroup(id);
  const existingChannel = getLogicalChannel(id);
  if (existingGroup && !existingChannel) throw new Error(`agent group already exists without logical channel: ${id}`);
  if (existingChannel && !existingGroup) throw new Error(`logical channel already exists without agent group: ${id}`);

  const group: AgentGroup = existingGroup ?? { id, name: title, folder: id, created_at: now };
  if (!existingGroup) {
    createAgentGroup(group);
  }
  if (!existingChannel) {
    createLogicalChannel({ id, name: title, kind: 'front', agent_group_id: id, created_at: now });
  }

  ensureQaGroupFiles(group, title, displayName, kind);
  if (!existingGroup) {
    materializeNewGroupRuntime(id, { channel: 'codex-oauth' });
  }
  if (kind === 'course') {
    const adapter = loadLearningDomainAdapter(group);
    if (!adapter) throw new Error(`course template did not create a learning adapter: ${id}`);
    ensureLearningCourse(id, adapter.learner_key ?? 'owner', adapter);
  }

  if (input.allowRebind && existingBinding && existingBinding.logical_channel_id !== id) {
    const previousChannel = getLogicalChannel(existingBinding.logical_channel_id);
    const previousGroup = previousChannel ? getAgentGroup(previousChannel.agent_group_id) : undefined;
    if (previousGroup && previousGroup.folder !== group.folder) {
      const handoff = handoffQaReadingArtifacts(previousGroup.folder, group.folder);
      log.info('QA template reading artifacts handed off during rebind', {
        sourceAgentGroupId: previousGroup.id,
        targetAgentGroupId: group.id,
        ...handoff,
      });
    }
  }

  const bindingId = existingBinding?.id ?? `lcb-${id}-${parsed.topicId}`;
  upsertLogicalChannelBinding({
    id: bindingId,
    logical_channel_id: id,
    channel_type: parsed.channelType,
    platform_id: parsed.platformId,
    thread_id: parsed.threadId,
    role: 'primary',
    created_at: existingBinding?.created_at ?? now,
  });

  return {
    agentGroupId: id,
    logicalChannelId: id,
    folder: id,
    bindingId,
    created: existingGroup === undefined,
  };
}

export function handoffQaReadingArtifacts(sourceFolder: string, targetFolder: string): QaReadingArtifactHandoffResult {
  const result: QaReadingArtifactHandoffResult = {
    filesCopied: 0,
    directoriesCreated: 0,
    existingTargetsPreserved: 0,
    symlinksSkipped: 0,
  };
  if (sourceFolder === targetFolder) return result;

  const groupsRoot = path.resolve(qaTemplateHost.get().groupsDir);
  const sourceRoot = resolveGroupArtifactRoot(groupsRoot, sourceFolder);
  const targetRoot = resolveGroupArtifactRoot(groupsRoot, targetFolder);
  if (!fs.existsSync(sourceRoot)) return result;

  mergeMissingReadingTree(sourceRoot, targetRoot, result);
  return result;
}

function resolveGroupArtifactRoot(groupsRoot: string, folder: string): string {
  const groupRoot = path.resolve(groupsRoot, folder);
  if (groupRoot !== groupsRoot && !groupRoot.startsWith(`${groupsRoot}${path.sep}`)) {
    throw new Error(`QA group folder escapes groups root: ${folder}`);
  }
  if (groupRoot === groupsRoot) throw new Error('QA group folder must not be the groups root');
  return path.join(groupRoot, 'ebooks');
}

function mergeMissingReadingTree(sourcePath: string, targetPath: string, result: QaReadingArtifactHandoffResult): void {
  const sourceStat = fs.lstatSync(sourcePath);
  if (sourceStat.isSymbolicLink()) {
    result.symlinksSkipped += 1;
    return;
  }

  if (sourceStat.isDirectory()) {
    if (fs.existsSync(targetPath)) {
      const targetStat = fs.lstatSync(targetPath);
      if (!targetStat.isDirectory() || targetStat.isSymbolicLink()) {
        result.existingTargetsPreserved += 1;
        return;
      }
    } else {
      fs.mkdirSync(targetPath, { recursive: true });
      result.directoriesCreated += 1;
    }
    for (const entry of fs.readdirSync(sourcePath).sort()) {
      mergeMissingReadingTree(path.join(sourcePath, entry), path.join(targetPath, entry), result);
    }
    return;
  }

  if (!sourceStat.isFile()) return;
  if (fs.existsSync(targetPath)) {
    result.existingTargetsPreserved += 1;
    return;
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  try {
    fs.copyFileSync(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
    result.filesCopied += 1;
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EEXIST') {
      result.existingTargetsPreserved += 1;
      return;
    }
    throw err;
  }
}

function ensureQaGroupFiles(group: AgentGroup, title: string, topicName: string, kind: QaTemplateKind): void {
  const folder = group.folder;

  initGroupFilesystem(group);

  const dir = path.join(qaTemplateHost.get().groupsDir, folder);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const staticPromptPath = instructionFilePath(dir, STATIC_INSTRUCTIONS_FILE);
  if (!fs.existsSync(staticPromptPath) && !fs.existsSync(path.join(dir, STATIC_INSTRUCTIONS_FILE))) {
    ensureInstructionsDir(dir);
    fs.writeFileSync(staticPromptPath, renderQaClaudeMd(title, topicName, kind), 'utf8');
  }

  if (kind === 'book' || kind === 'course') {
    ensureQaKnowledgeBaseMounts(group.id, kind);
  }
  if (kind === 'course') {
    ensureRuntimeCourseAdapter(dir, group.id, title);
  }
}

function ensureRuntimeCourseAdapter(dir: string, courseId: string, title: string): void {
  const adapterPath = path.join(dir, 'learning-domain.json');
  if (fs.existsSync(adapterPath)) return;

  const adapter = {
    schema_version: 1,
    id: courseId,
    adapter_version: 'runtime-v1',
    label: title,
    course_plan_mode: 'runtime',
    learner_key: 'owner',
    learner_profile: {
      scope: 'owner',
      purpose_status: 'unregistered',
    },
    anchor_goal: PENDING_COURSE_PURPOSE,
    competence_model: [],
    concept_graph: {},
    knowledge_types: ['conceptual', 'procedural', 'transfer', 'reflection'],
    misconception_library: [],
    activity_generators: [
      {
        id: 'runtime-explanation',
        move: 'explain',
        description: 'Explain one plan-aligned idea after the course is active.',
      },
      {
        id: 'runtime-practice',
        move: 'practice',
        description: 'Offer one learner-requested or diagnostically justified practice activity.',
      },
      {
        id: 'runtime-reflection',
        move: 'reflect',
        description: 'Invite reflection on progress, confusion, or a requested plan revision.',
      },
    ],
    representation_rules: [
      'Choose representations only after the learner-defined purpose and current runtime plan are available.',
      'Keep every required response possible through Telegram text, voice, or native controls.',
      'Prefer the smallest representation that materially improves understanding.',
    ],
    evidence_rules: [
      'Do not treat explanation, exposure, or message delivery as evidence of learning.',
      'Record evidence only from a learner response, performance, self-explanation, or reflection.',
      'Treat ambiguity or a poor activity as an alternative to assuming a learner knowledge gap.',
    ],
    epistemic_rules: [
      'Separate established facts, interpretations, assumptions, and uncertainty.',
      'Use source checking when a claim depends on current or domain-specific facts.',
      'Do not claim mastery from a single response or recognition-only answer.',
    ],
    safety_boundaries: [
      'Do not begin teaching while the course is planning or awaiting explicit start confirmation.',
      'Do not invent a course purpose, outcome, module, or learner preference that has not been registered.',
      'Respect domain-specific safety constraints recorded in the runtime course plan.',
    ],
  };
  fs.writeFileSync(adapterPath, `${JSON.stringify(adapter, null, 2)}\n`, 'utf8');
}

function renderQaClaudeMd(title: string, topicName: string, kind: QaTemplateKind): string {
  if (kind === 'course') {
    return [
      `# ${title}`,
      '',
      `You are the dedicated course-planning and teaching agent for: ${topicName}.`,
      '',
      'The durable course lifecycle is `planning -> awaiting_start_confirmation -> active`.',
      '',
      "During `planning`, discuss and register the learner's actual course purpose and a revisable course plan. Do not infer the purpose from the topic title and do not invent outcomes, modules, or learner preferences.",
      '',
      'When the purpose and initial plan are ready, move to `awaiting_start_confirmation` and explicitly ask whether the learner wants to start. Do not begin teaching until the learner clearly confirms.',
      '',
      'During `active`, follow the current runtime plan while treating free-form learner messages as first-class direction. When the learner changes the purpose, scope, priorities, pacing, or plan, call `update_learning_course` to persist the revision before continuing from the updated plan.',
      '',
      'Keep durable notes and task-specific artifacts under `data/` in this group folder.',
      '',
    ].join('\n');
  }
  return [
    `# ${title}`,
    '',
    `You are a dedicated QA agent for: ${topicName}.`,
    '',
    'Answer questions directly, preserve context across follow-ups, and treat this workspace as a focused reading/research thread.',
    '',
    'Use web or source-checking tools when the answer depends on current facts, precise citations, or uncertain claims.',
    '',
    'Keep durable notes and task-specific artifacts under `data/` in this group folder.',
    '',
  ].join('\n');
}

function titleForKind(kind: QaTemplateKind, displayName: string): string {
  if (kind === 'book') return `QA Book: ${displayName}`;
  if (kind === 'course') return `Course: ${displayName}`;
  return `QA: ${displayName}`;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}
