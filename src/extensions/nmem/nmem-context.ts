import { execFile } from 'child_process';
import { promisify } from 'util';

import type { BeforeWakeHook } from '../../shared/contracts/host-hooks.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getSession } from '../../shared/db/sessions.js';
import { isRehearsalMode } from '../../shared/runtime/rehearsal-mode.js';

import { log } from '../../shared/log.js';
import { nmemBin, nmemCliEnv } from './nmem-cli.js';
import { nmemSettings } from './host-context.js';
import { resolveNmemPolicy } from './nmem-policy.js';
import type { AgentGroup, Session } from '../../shared/types.js';
import { resolveNmemSessionRuntime } from './runtime-route.js';

const execFileAsync = promisify(execFile);

const CONTEXT_TTL_MS = 10 * 60 * 1000;
const CONTEXT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_CONTEXT_CHARS = 12_000;
const START_MARKER = '<!-- nanoclaw:nmem-context:start -->';
const END_MARKER = '<!-- nanoclaw:nmem-context:end -->';

const contextCache = new Map<string, { at: number; block: string | null }>();

interface ContextBundle {
  generated_at?: string;
  agent_profile?: {
    agent_id?: string;
    slug?: string;
    display_name?: string;
    instructions?: string;
  };
  active_space?: {
    space_name?: string;
    primary_space_id?: string;
    instructions?: string;
  };
  rule_stack?: {
    status?: string;
    paths?: {
      global?: string;
      agent?: string;
    };
  };
  working_memory?: {
    exists?: boolean;
    content?: string;
  };
}

export function isNmemWorkingMemoryEnabled(): boolean {
  return nmemSettings.get().get('NMEM_WORKING_MEMORY_ENABLED', { source: 'process' }) !== '0';
}

async function nmemWorkingMemoryBlock(session: Session, agentGroup: AgentGroup): Promise<string | null> {
  if (!isNmemWorkingMemoryEnabled()) return null;

  let policy;
  try {
    policy = resolveNmemPolicy(session);
  } catch (err) {
    log.warn('nmem-context: policy resolution failed', { sessionId: session.id, err });
    return null;
  }
  if (!policy.workingMemoryEnabled) return null;

  const sourceApp = sourceAppForProvider(resolveProviderName(session, agentGroup));
  return readNmemContextBlock({
    agentGroupId: agentGroup.id,
    sourceApp,
    space: policy.space,
  });
}

export const nmemWorkingMemoryHook: BeforeWakeHook = {
  name: 'working-memory',
  handle: async (_entries, context) => {
    if (!context.target || isRehearsalMode()) return undefined;
    const session = getSession(context.sessionId);
    const agentGroup = getAgentGroup(context.agentGroupId);
    if (!session || !agentGroup) return undefined;
    const block = await nmemWorkingMemoryBlock(session, agentGroup);
    return block ? [{ label: 'nmem-working-memory', text: block }] : undefined;
  },
};

export function sourceAppForProvider(provider: string | null | undefined): string {
  if (provider === 'claude') return 'claude-code';
  if (provider === 'codex') return 'codex';
  return provider || 'codex';
}

export function renderNmemContextBlock(stdout: string, sourceApp: string): string | null {
  let bundle: ContextBundle;
  try {
    bundle = JSON.parse(stdout) as ContextBundle;
  } catch {
    return null;
  }

  const maxChars = maxContextChars();
  const sections: string[] = [];
  const agent = bundle.agent_profile;
  const space = bundle.active_space;
  const wm = bundle.working_memory;

  const identityBits = [
    agent?.display_name ? `agent="${escapeXml(agent.display_name)}"` : null,
    agent?.agent_id ? `agent_id="${escapeXml(agent.agent_id)}"` : null,
    space?.space_name ? `space="${escapeXml(space.space_name)}"` : null,
    space?.primary_space_id ? `space_id="${escapeXml(space.primary_space_id)}"` : null,
  ].filter(Boolean);
  if (identityBits.length > 0) {
    sections.push(`<memory_identity ${identityBits.join(' ')} />`);
  }

  if (agent?.instructions?.trim()) {
    sections.push(
      `<agent_memory_instructions>${escapeXml(bound(agent.instructions.trim(), 2000))}</agent_memory_instructions>`,
    );
  }
  if (space?.instructions?.trim()) {
    sections.push(
      `<space_memory_instructions>${escapeXml(bound(space.instructions.trim(), 2000))}</space_memory_instructions>`,
    );
  }
  if (wm?.exists && wm.content?.trim()) {
    sections.push(`<working_memory>\n${escapeXml(bound(wm.content.trim(), maxChars))}\n</working_memory>`);
  }

  if (sections.length === 0) return null;

  const generatedAt = bundle.generated_at ? ` generated_at="${escapeXml(bundle.generated_at)}"` : '';
  return [
    START_MARKER,
    `<nowledge_mem_context source_app="${escapeXml(sourceApp)}"${generatedAt}>`,
    ...sections,
    '</nowledge_mem_context>',
    END_MARKER,
  ].join('\n');
}

async function readNmemContextBlock(input: {
  agentGroupId: string;
  sourceApp: string;
  space: string | null;
}): Promise<string | null> {
  const cacheKey = `${input.agentGroupId}\0${input.sourceApp}\0${input.space ?? ''}`;
  const now = Date.now();
  const cached = contextCache.get(cacheKey);
  if (cached && now - cached.at < CONTEXT_TTL_MS) return cached.block;

  let env: NodeJS.ProcessEnv;
  try {
    env = { ...nmemSettings.get().processEnv(), ...nmemCliEnv(), NMEM_AGENT_ID: input.agentGroupId };
  } catch (err) {
    log.warn('nmem-context: context load failed', {
      agentGroupId: input.agentGroupId,
      sourceApp: input.sourceApp,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  if (input.space) {
    env.NMEM_SPACE = input.space;
  } else {
    delete env.NMEM_SPACE;
  }

  let block: string | null = null;
  try {
    const { stdout } = await execFileAsync(nmemBin(), ['--json', 'context', '--source-app', input.sourceApp], {
      env,
      timeout: CONTEXT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    block = renderNmemContextBlock(stdout, input.sourceApp);
  } catch (err) {
    log.warn('nmem-context: context load failed', {
      agentGroupId: input.agentGroupId,
      sourceApp: input.sourceApp,
      err: err instanceof Error ? err.message : String(err),
    });
  }

  contextCache.set(cacheKey, { at: now, block });
  return block;
}

function resolveProviderName(session: Session, _agentGroup: AgentGroup): string {
  return resolveNmemSessionRuntime(session);
}

function maxContextChars(): number {
  const raw = Number(
    nmemSettings.get().get('NMEM_CONTEXT_MAX_CHARS', { source: 'process' }) ?? DEFAULT_MAX_CONTEXT_CHARS,
  );
  if (!Number.isFinite(raw)) return DEFAULT_MAX_CONTEXT_CHARS;
  return Math.max(1000, Math.min(50_000, Math.floor(raw)));
}

function bound(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n\n[truncated]`;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
