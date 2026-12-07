import {
  deleteNmemScopeSetting,
  getNmemScopeSetting,
  listNmemScopeSettings,
  normalizeNmemMode,
  normalizeNmemCapabilityMode,
  normalizeNmemScope,
  upsertNmemScopeSetting,
} from './nmem-policy.js';
import { defineCliCommand, type CliCommand } from '../../shared/contracts/cli-resource.js';

function normalizeArgs(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) out[key.replace(/-/g, '_')] = value;
  return out;
}

function parseScopeArgs(raw: Record<string, unknown>): {
  scopeType: 'default' | 'logical_channel' | 'messaging_group';
  scopeId: string;
} {
  const args = normalizeArgs(raw);
  const scopeType = String(args.scope_type ?? 'default');
  const scopeId = typeof args.scope_id === 'string' ? args.scope_id : undefined;
  const normalized = normalizeNmemScope(scopeType, scopeId);
  return { scopeType: normalized.scopeType, scopeId: normalized.scopeId };
}

export const nmemSettingsCommands: CliCommand[] = [
  defineCliCommand({
    name: 'nmem-settings-list',
    description: 'List nMem export / Working Memory settings by scope.',
    access: 'open',
    resource: 'nmem-settings',
    parseArgs: () => ({}),
    handler: async () => listNmemScopeSettings(),
  }),

  defineCliCommand({
    name: 'nmem-settings-get',
    description: 'Get one nMem setting. Use --scope-type default|logical_channel|messaging_group [--scope-id <id>].',
    access: 'open',
    resource: 'nmem-settings',
    parseArgs: parseScopeArgs,
    handler: async ({ scopeType, scopeId }) => {
      const row = getNmemScopeSetting(scopeType, scopeId);
      return (
        row ?? {
          scope_type: scopeType,
          scope_id: scopeId,
          export_mode: 'inherit',
          working_memory_mode: 'inherit',
          write_mode: 'inherit',
          capability_mode: 'inherit',
          space: null,
          inherited: true,
        }
      );
    },
  }),

  defineCliCommand({
    name: 'nmem-settings-set',
    description:
      'Set nMem policy. Use --scope-type default|logical_channel|messaging_group [--scope-id <id>] ' +
      '[--export-mode inherit|enabled|disabled] [--working-memory-mode inherit|enabled|disabled] ' +
      '[--write-mode inherit|enabled|disabled] [--capability-mode inherit|observe|contribute|curate|admin] ' +
      '[--space <name>] [--clear-space].',
    access: 'approval',
    resource: 'nmem-settings',
    parseArgs: (raw) => {
      const args = normalizeArgs(raw);
      const { scopeType, scopeId } = parseScopeArgs(args);
      const exportMode = normalizeNmemMode(args.export_mode, '--export-mode');
      const workingMemoryMode = normalizeNmemMode(args.working_memory_mode, '--working-memory-mode');
      const writeMode = normalizeNmemMode(args.write_mode, '--write-mode');
      const capabilityMode = normalizeNmemCapabilityMode(args.capability_mode);
      const clearSpace = args.clear_space === true || args.clear_space === 'true';
      const hasSpace = args.space !== undefined;
      if (!exportMode && !workingMemoryMode && !writeMode && !capabilityMode && !hasSpace && !clearSpace) {
        throw new Error(
          'Nothing to set — provide --export-mode, --working-memory-mode, --write-mode, --capability-mode, --space, or --clear-space',
        );
      }
      return {
        scopeType,
        scopeId,
        exportMode,
        workingMemoryMode,
        writeMode,
        capabilityMode,
        space: clearSpace ? null : hasSpace ? String(args.space) : undefined,
      };
    },
    handler: async (args) =>
      upsertNmemScopeSetting({
        scopeType: args.scopeType,
        scopeId: args.scopeId,
        exportMode: args.exportMode,
        workingMemoryMode: args.workingMemoryMode,
        writeMode: args.writeMode,
        capabilityMode: args.capabilityMode,
        space: args.space,
      }),
  }),

  defineCliCommand({
    name: 'nmem-settings-unset',
    description:
      'Remove one explicit nMem setting so the scope inherits defaults again. Use --scope-type ... [--scope-id <id>].',
    access: 'approval',
    resource: 'nmem-settings',
    parseArgs: parseScopeArgs,
    handler: async ({ scopeType, scopeId }) => ({
      removed: deleteNmemScopeSetting(scopeType, scopeId),
      scope_type: scopeType,
      scope_id: scopeId,
    }),
  }),
];
