import { getRuntimeEvents, recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import {
  grantedMcpToolNames,
  mcpToolCatalog,
  mentionedMcpToolNames,
  type McpToolCatalog,
} from '../../shared/extension-host/feature-owners.js';
import { fragmentHostText, type ComposedGroupClaudeMd } from '../../shared/groups-host/claude-md-compose.js';
import { log } from '../../shared/log.js';

export interface InstructionToolGap {
  tool: string;
  fragments: string[];
}

const GAP_KIND = 'group-config.tool-mention-gap';
const MATCHED_KIND = 'group-config.tool-mentions-matched';
const REPEAT_WHILE_GAPPED_MS = 24 * 60 * 60_000;

export function instructionToolGaps(composed: ComposedGroupClaudeMd, catalog: McpToolCatalog): InstructionToolGap[] {
  if (composed.mcpTools === undefined) return [];
  const granted = grantedMcpToolNames(composed.mcpTools, catalog);
  const byTool = new Map<string, string[]>();
  for (const name of [...composed.plan.fragments.keys()].sort()) {
    const text = fragmentHostText(composed.plan.fragments.get(name)!);
    if (text === null) continue;
    for (const tool of mentionedMcpToolNames(text, catalog.names)) {
      if (!granted.has(tool)) byTool.set(tool, [...(byTool.get(tool) ?? []), name]);
    }
  }
  return [...byTool.keys()].sort().map((tool) => ({ tool, fragments: byTool.get(tool)! }));
}

let cachedCatalog: McpToolCatalog | undefined;
const lastReported = new Map<string, { signature: string | null; recordedAt: number }>();

export function resetInstructionToolGapState(): void {
  cachedCatalog = undefined;
  lastReported.clear();
}

function lastRecordedGap(agentGroupId: string): boolean {
  const [latest] = getRuntimeEvents({ agentGroupId, kinds: [GAP_KIND, MATCHED_KIND], limit: 1 });
  return latest?.kind === GAP_KIND;
}

export interface InstructionToolGapDeps {
  catalog?: () => McpToolCatalog;
  now?: () => number;
}

export function reportInstructionToolGaps(
  agentGroupId: string,
  composed: ComposedGroupClaudeMd,
  deps: InstructionToolGapDeps = {},
): InstructionToolGap[] {
  try {
    const catalog = deps.catalog?.() ?? (cachedCatalog ??= mcpToolCatalog());
    const now = (deps.now ?? Date.now)();
    const gaps = instructionToolGaps(composed, catalog);
    const previous = lastReported.get(agentGroupId);
    if (gaps.length > 0) {
      const missingTools = gaps.map((gap) => gap.tool);
      const fragments = [...new Set(gaps.flatMap((gap) => gap.fragments))].sort();
      const signature = `${missingTools.join(',')}|${fragments.join(',')}`;
      const due = !previous || previous.signature !== signature || now - previous.recordedAt >= REPEAT_WHILE_GAPPED_MS;
      if (due) {
        recordRuntimeEvent({
          severity: 'warn',
          summary: `说明提到了名单里没有的工具：${missingTools.join(', ')}`,
          agentGroupId,
          detail: { kind: GAP_KIND, missingTools, fragments },
        });
        lastReported.set(agentGroupId, { signature, recordedAt: now });
      }
      return gaps;
    }
    const wasGapped = previous ? previous.signature !== null : lastRecordedGap(agentGroupId);
    if (wasGapped) {
      recordRuntimeEvent({
        severity: 'info',
        summary: '说明提到的工具都在名单里',
        agentGroupId,
        detail: { kind: MATCHED_KIND },
      });
    }
    lastReported.set(agentGroupId, { signature: null, recordedAt: now });
    return gaps;
  } catch (err) {
    log.warn('instruction tool mention check failed; the container starts as usual', {
      agentGroupId,
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}
