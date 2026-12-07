import {
  containerSkillEnabled,
  mcpToolModuleCallable,
  mcpToolModuleEnabled,
} from '../extension-host/feature-owners.js';
import { installedDisabledExtensions } from '../extension-host/installed-extensions.js';
import fs from 'fs';
import path from 'path';

import { GROUPS_DIR } from '../config.js';
import type { InstructionFragmentContribution } from '../contracts/instruction-fragment.js';
import type { McpServerConfig } from './group-config-contract.js';
import { getGroupConfig } from './group-config.js';
import { log } from '../log.js';
import type { AgentGroup } from '../types.js';
import {
  AGENT_INSTRUCTIONS_DIR,
  AGENT_MEMORY_FILE,
  ensureInstructionsDir,
  COMPOSED_INSTRUCTIONS_FILE,
  ensureMemoryFile,
  instructionFilePath,
  removeRootGeneratedFiles,
  SHARED_INSTRUCTIONS_FILE,
  INSTRUCTION_FILE_PATHS,
  migrateAgentInstructionFiles,
  reclaimRootLocalFile,
} from './agent-instruction-files.js';

const SHARED_SKILLS_CONTAINER_BASE = '/app/skills';
export const SHARED_MCP_TOOLS_CONTAINER_BASE = '/app/src/shared/mcp-tools';

export const MCP_TOOLS_HOST_SUBPATH = path.join('container', 'agent-runner', 'src', 'shared', 'mcp-tools');

const COMPOSED_HEADER =
  '<!-- Composed at spawn — do not edit. Per-group content lives in .agent-instructions/ and AGENT_MEMORY.md. -->';

const RESERVED_FRAGMENT_PREFIXES = ['skill-', 'module-', 'mcp-', 'feature-'];

let instructionFragments: readonly InstructionFragmentContribution[] = Object.freeze([]);

/**
 * Install the extensions' instruction fragments, once, before any container
 * starts. Names were made unique by composition; this checks they fit the
 * fragment directory: a lower-case slug, outside the reserved prefixes.
 */
export function installInstructionFragments(contributions: readonly InstructionFragmentContribution[]): void {
  for (const contribution of contributions) {
    if (
      !/^[a-z0-9][a-z0-9-]*$/.test(contribution.name) ||
      RESERVED_FRAGMENT_PREFIXES.some((prefix) => contribution.name.startsWith(prefix))
    ) {
      throw new Error(`Invalid instruction fragment name: ${contribution.name}`);
    }
  }
  instructionFragments = Object.freeze([...contributions]);
}

export interface GroupClaudeMdFragment {
  type: 'symlink' | 'inline';
  content: string;
}

export interface GroupClaudeMdPlan {
  fragments: Map<string, GroupClaudeMdFragment>;
  body: string;
}

export interface GroupClaudeMdPlanInputs {
  sourceDir: string;
  mcpServers: Record<string, McpServerConfig>;
  urlPrefetch: boolean;
  mcpTools?: readonly string[];
  contributedFragments?: ReadonlyMap<string, string>;
  disabledExtensions?: readonly string[];
}

export function planGroupClaudeMd(group: { id: string }, inputs: GroupClaudeMdPlanInputs): GroupClaudeMdPlan {
  const { sourceDir: groupDir, mcpServers, urlPrefetch, mcpTools } = inputs;
  const disabled = inputs.disabledExtensions ?? [];
  const desired = new Map<string, GroupClaudeMdFragment>();

  const skillsHostDir = path.join(process.cwd(), 'container', 'skills');
  if (fs.existsSync(skillsHostDir)) {
    for (const skillName of fs.readdirSync(skillsHostDir)) {
      const hostFragment = path.join(skillsHostDir, skillName, 'instructions.md');
      if (fs.existsSync(hostFragment) && containerSkillEnabled(skillName, disabled)) {
        desired.set(`skill-${skillName}.md`, {
          type: 'symlink',
          content: `${SHARED_SKILLS_CONTAINER_BASE}/${skillName}/instructions.md`,
        });
      }
    }
  }

  const mcpToolsHostDir = path.join(process.cwd(), MCP_TOOLS_HOST_SUBPATH);
  if (fs.existsSync(mcpToolsHostDir)) {
    for (const entry of fs.readdirSync(mcpToolsHostDir)) {
      const match = entry.match(/^(.+)\.instructions\.md$/);
      if (!match) continue;
      const moduleName = match[1];
      const hasLearningAdapter =
        fs.existsSync(path.join(groupDir, 'learning-domain.json')) ||
        fs.existsSync(path.join(process.cwd(), 'config', 'learning-domains', `${group.id}.json`));
      if (moduleName === 'learning' && !hasLearningAdapter) continue;
      if (!mcpToolModuleEnabled(moduleName, disabled)) continue;
      if (!mcpToolModuleCallable(moduleName, mcpTools)) continue;
      desired.set(`module-${moduleName}.md`, {
        type: 'symlink',
        content: `${SHARED_MCP_TOOLS_CONTAINER_BASE}/${entry}`,
      });
    }
  }

  for (const [name, mcp] of Object.entries(mcpServers)) {
    if (mcp.instructions) {
      desired.set(`mcp-${name}.md`, {
        type: 'inline',
        content: mcp.instructions,
      });
    }
  }

  if (urlPrefetch && mcpToolModuleEnabled('prefetch', disabled)) {
    desired.set('feature-url-prefetch.md', {
      type: 'inline',
      content:
        '## URL prefetch\n\n' +
        '`<prefetched_link …/>` elements inside a `<message>` indicate that the host has already fetched the URL and cached the body locally. ' +
        'Call the `read_prefetched_url(url)` MCP tool with that URL to retrieve the body. ' +
        'Do NOT call WebFetch on prefetched URLs — it would refetch from the network unnecessarily.\n',
    });
  }

  for (const [name, content] of inputs.contributedFragments ?? []) {
    desired.set(`${name}.md`, { type: 'inline', content });
  }

  const imports = [`@./${AGENT_INSTRUCTIONS_DIR}/${SHARED_INSTRUCTIONS_FILE}`];
  for (const relativePath of INSTRUCTION_FILE_PATHS) {
    if (fs.existsSync(path.join(groupDir, relativePath))) imports.push(`@./${relativePath}`);
  }
  for (const name of [...desired.keys()].sort()) {
    imports.push(`@./.claude-fragments/${name}`);
  }
  imports.push(`@./${AGENT_MEMORY_FILE}`);
  const body = [COMPOSED_HEADER, ...imports, ''].join('\n');

  return { fragments: desired, body };
}

export interface ComposedGroupClaudeMd {
  plan: GroupClaudeMdPlan;
  mcpTools: readonly string[] | undefined;
}

export function fragmentHostText(fragment: GroupClaudeMdFragment): string | null {
  if (fragment.type === 'inline') return fragment.content;
  const hostBases: [string, string][] = [
    [SHARED_MCP_TOOLS_CONTAINER_BASE, path.join(process.cwd(), MCP_TOOLS_HOST_SUBPATH)],
    [SHARED_SKILLS_CONTAINER_BASE, path.join(process.cwd(), 'container', 'skills')],
  ];
  for (const [containerBase, hostBase] of hostBases) {
    if (!fragment.content.startsWith(`${containerBase}/`)) continue;
    try {
      return fs.readFileSync(path.join(hostBase, fragment.content.slice(containerBase.length + 1)), 'utf8');
    } catch {
      return null;
    }
  }
  return null;
}

export function composeGroupClaudeMd(group: AgentGroup): ComposedGroupClaudeMd {
  const groupDir = path.resolve(GROUPS_DIR, group.folder);
  if (!fs.existsSync(groupDir)) {
    fs.mkdirSync(groupDir, { recursive: true });
  }

  ensureInstructionsDir(groupDir);
  reclaimRootLocalFile(groupDir);

  const sharedFile = instructionFilePath(groupDir, SHARED_INSTRUCTIONS_FILE);
  syncSharedClaudeMd(sharedFile);

  const fragmentsDir = path.join(groupDir, '.claude-fragments');
  if (!fs.existsSync(fragmentsDir)) {
    fs.mkdirSync(fragmentsDir, { recursive: true });
  }

  const mcpTools = readGroupMcpTools(group.id);
  const plan = planGroupClaudeMd(group, {
    sourceDir: groupDir,
    mcpServers: readGroupMcpServers(group.id),
    urlPrefetch: readGroupUrlPrefetch(group.id),
    mcpTools,
    contributedFragments: renderInstructionFragments(group),
    disabledExtensions: installedDisabledExtensions(),
  });

  for (const existing of fs.readdirSync(fragmentsDir)) {
    if (!plan.fragments.has(existing)) {
      fs.unlinkSync(path.join(fragmentsDir, existing));
    }
  }
  for (const [name, frag] of plan.fragments) {
    const fragPath = path.join(fragmentsDir, name);
    if (frag.type === 'symlink') {
      syncSymlink(fragPath, frag.content);
    } else {
      writeAtomic(fragPath, frag.content);
    }
  }

  writeAtomic(instructionFilePath(groupDir, COMPOSED_INSTRUCTIONS_FILE), plan.body);
  removeRootGeneratedFiles(groupDir);

  ensureMemoryFile(groupDir);
  return { plan, mcpTools };
}

function renderInstructionFragments(group: AgentGroup): Map<string, string> {
  const rendered = new Map<string, string>();
  for (const contribution of instructionFragments) {
    const content = contribution.render(group);
    if (content !== null) rendered.set(contribution.name, content);
  }
  return rendered;
}

function readGroupMcpServers(agentGroupId: string): Record<string, McpServerConfig> {
  try {
    return getGroupConfig(agentGroupId)?.mcpServers ?? {};
  } catch {
    return {};
  }
}

function readGroupUrlPrefetch(agentGroupId: string): boolean {
  try {
    return getGroupConfig(agentGroupId)?.urlPrefetch === true;
  } catch {
    return false;
  }
}

function readGroupMcpTools(agentGroupId: string): string[] | undefined {
  try {
    return getGroupConfig(agentGroupId)?.mcpTools;
  } catch {
    return undefined;
  }
}

export function migrateGroupsToClaudeLocal(): void {
  if (!fs.existsSync(GROUPS_DIR)) return;

  const actions: string[] = [];

  for (const entry of fs.readdirSync(GROUPS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'global') continue;

    const groupDir = path.join(GROUPS_DIR, entry.name);

    const oldGlobalLink = path.join(groupDir, '.claude-global.md');
    try {
      fs.lstatSync(oldGlobalLink);
      fs.unlinkSync(oldGlobalLink);
      actions.push(`${entry.name}/.claude-global.md removed`);
    } catch {}

    const claudeMd = path.join(groupDir, 'CLAUDE.md');
    const claudeLocal = path.join(groupDir, 'CLAUDE.local.md');
    if (
      fs.existsSync(claudeMd) &&
      !fs.existsSync(claudeLocal) &&
      !fs.existsSync(instructionFilePath(groupDir, 'CLAUDE.local.md')) &&
      !fs.readFileSync(claudeMd, 'utf8').startsWith('<!-- Composed at spawn')
    ) {
      fs.renameSync(claudeMd, claudeLocal);
      actions.push(`${entry.name}/CLAUDE.md → CLAUDE.local.md`);
    }
  }

  const globalDir = path.join(GROUPS_DIR, 'global');
  if (fs.existsSync(globalDir)) {
    fs.rmSync(globalDir, { recursive: true, force: true });
    actions.push('groups/global/ removed');
  }

  if (actions.length > 0) {
    log.info('Migrated groups to CLAUDE.local.md model', { actions });
  }

  migrateAgentInstructionFiles(GROUPS_DIR);
}

function syncSymlink(linkPath: string, target: string): void {
  let currentTarget: string | null = null;
  try {
    currentTarget = fs.readlinkSync(linkPath);
  } catch {}
  if (currentTarget === target) return;
  try {
    fs.unlinkSync(linkPath);
  } catch {}
  fs.symlinkSync(target, linkPath);
}

function syncSharedClaudeMd(targetPath: string): void {
  const sourcePath = path.join(process.cwd(), 'container', 'CLAUDE.md');
  let desired: string;
  try {
    desired = fs.readFileSync(sourcePath, 'utf-8');
  } catch {
    desired = '';
  }
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) fs.unlinkSync(targetPath);
  } catch {}
  let current: string | null = null;
  try {
    current = fs.readFileSync(targetPath, 'utf-8');
  } catch {}
  if (current === desired) return;
  writeAtomic(targetPath, desired);
}

function writeAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}
