import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

import { cliHost } from '../host-context.js';
import { deleteAgentGroupCascade, getAgentGroup } from '../../../shared/db/agent-groups.js';
import { getDb } from '../../../shared/db/connection.js';
import { getSession } from '../../../shared/db/sessions.js';
import { getAgentGroupImageTag, setAgentGroupImageTag } from '../../../shared/db/agent-group-images.js';
import { resolveGroupFolderPath } from '../../../shared/groups-host/group-folder.js';
import { provisionAgentGroup } from '../../../shared/groups-host/group-provision.js';
import {
  EFFORT_VALUES,
  validateMcpServerConfig,
  normalizeStoredGroupConfig,
  type ContainerConfig,
  type McpServerConfig,
} from '../../../shared/groups-host/group-config-contract.js';
import { saveGroupConfig, type GroupConfigPatch } from '../../../shared/groups-host/group-config-save.js';
import { getCurrentGroupConfigRevisionId } from '../../../shared/groups-host/config-revisions.js';
import { getCurrentGroupConfig } from '../../../shared/groups-host/config-revisions.js';
import { getGroupConfig } from '../../../shared/groups-host/group-config.js';
import { validateMount } from '../../../shared/mount-security/index.js';
import {
  RUNTIME_CHANNELS,
  channelRuntime,
  isRuntimeChannel,
  parseRuntimeRoutesConfig,
  resolveRuntimeRoute,
  routeAuth,
  RuntimeRouteConfigurationError,
} from '../../../shared/groups-host/runtime-routes.js';
import { getModelConnections } from '../../../shared/credentials/model-connections.js';
import { log } from '../../../shared/log.js';
import type { AgentGroup } from '../../../shared/types.js';
import { setGroupInstructions, snapshotInstructions } from '../../../shared/config-history/service.js';
import type { CliResource } from '../../../shared/contracts/cli-resource.js';

function cliActor(ctx: { caller?: string; agentGroupId?: string | null }): string {
  return ctx.caller === 'agent' ? `agent:${ctx.agentGroupId ?? 'unknown'}` : 'operator';
}

function saveFromCli(id: string, actor: string, reason: string, patch: GroupConfigPatch): void {
  saveGroupConfig({
    agentGroupId: id,
    patch,
    actor,
    source: 'cli',
    reason,
    operationId: `cli:${id}:${randomUUID()}`,
    expectedRevisionId: getCurrentGroupConfigRevisionId(id),
  });
}

function presentConfig(id: string): Record<string, unknown> {
  const current = getCurrentGroupConfig(id);
  const config = current?.config ?? normalizeStoredGroupConfig({});
  const runtimeRoutes = config.runtimeRoutes ?? null;
  const primary = runtimeRoutes ? runtimeRoutes.routes[runtimeRoutes.defaultRoute] : null;
  return {
    agent_group_id: id,
    runtime_route: primary,
    runtime_routes: runtimeRoutes,
    effort: config.effort ?? null,
    image_tag: getAgentGroupImageTag(id),
    assistant_name: config.assistantName ?? null,
    max_messages_per_prompt: config.maxMessagesPerPrompt ?? null,
    skills: config.skills,
    mcp_tools: config.mcpTools ?? null,
    mcp_servers: config.mcpServers,
    packages_apt: config.packages.apt,
    packages_npm: config.packages.npm,
    additional_mounts: config.additionalMounts,
    cli_scope: config.cliScope ?? 'group',
    revision: current?.revisionNumber ?? null,
    updated_at: current?.savedAt ?? null,
  };
}

function requireConfig(args: Record<string, unknown>): { id: string; config: ContainerConfig } {
  const id = args.id as string;
  if (!id) throw new Error('--id is required');
  if (!getAgentGroup(id)) throw new Error(`Agent group not found: ${id}`);
  return { id, config: getGroupConfig(id) ?? normalizeStoredGroupConfig({}) };
}

function booleanFlag(raw: unknown, flag: string): boolean {
  if (raw === undefined) return false;
  if (typeof raw === 'boolean') return raw;
  const value = String(raw).trim().toLowerCase();
  if (['true', '1', 'yes'].includes(value)) return true;
  if (['false', '0', 'no'].includes(value)) return false;
  throw new Error(`--${flag} accepts true or false, got "${String(raw)}"`);
}

export const groupsResource: CliResource = {
  name: 'group',
  plural: 'groups',
  table: 'agent_groups',
  description:
    'Agent group — a logical agent identity. Each group has its own workspace folder (CLAUDE.md, skills, container config), conversation history, and container image. Multiple messaging groups can be wired to one agent group.',
  idColumn: 'id',
  scopeField: 'id',
  agentScope: { group: { idIsAgentGroup: true } },
  columns: [
    { name: 'id', type: 'string', description: 'UUID.', generated: true },
    {
      name: 'name',
      type: 'string',
      description: 'Display name shown in logs, help output, and channel adapters. Does not need to be unique.',
      required: true,
      updatable: true,
    },
    {
      name: 'folder',
      type: 'string',
      description:
        'Directory name under groups/ on the host. Must be unique. Contains CLAUDE.md and skills/. Cannot be changed after creation.',
      required: true,
    },
    { name: 'created_at', type: 'string', description: 'Auto-set.', generated: true },
  ],
  operations: { list: 'open', get: 'open', update: 'approval' },
  customOperations: {
    create: {
      access: 'approval',
      description: 'Create and provision an agent group. Use --name <display-name> --folder <folder-name>.',
      handler: async (args) => {
        const name = args.name;
        const folder = args.folder;
        if (typeof name !== 'string' || name.trim().length === 0) throw new Error('--name is required');
        if (typeof folder !== 'string' || folder.length === 0) throw new Error('--folder is required');

        const groupDir = resolveGroupFolderPath(folder);
        if (fs.existsSync(groupDir)) {
          throw new Error(`group folder already exists: ${folder}`);
        }
        const group: AgentGroup = {
          id: randomUUID(),
          name,
          folder,
          created_at: new Date().toISOString(),
        };
        fs.mkdirSync(groupDir);

        try {
          const db = getDb();
          db.transaction(() => {
            provisionAgentGroup(group);
          })();
          return group;
        } catch (err) {
          try {
            fs.rmSync(groupDir, { recursive: true, force: true });
            // eslint-disable-next-line no-catch-all/no-catch-all
          } catch (cleanupErr) {
            log.warn('Failed to clean up reserved group directory', { groupDir, cleanupErr });
          }
          throw err;
        }
      },
    },
    delete: {
      access: 'approval',
      description:
        'Delete an agent group and its dependent rows (sessions, destinations, approvals, role grants, ' +
        'memberships, channel wirings). FK-ordered cascade in a single transaction. ' +
        'Use --id <group-id>. Out of scope: killing running containers, on-disk cleanup of groups/<folder>/ and data/v2-sessions/<group-id>/.',
      handler: async (args) => {
        const id = args.id as string;
        if (!id) throw new Error('--id is required');
        const db = getDb();

        const exists = db.prepare('SELECT 1 FROM agent_groups WHERE id = ? LIMIT 1').get(id);
        if (!exists) throw new Error(`group not found: ${id}`);

        const countRows = (sql: string, ...params: unknown[]): number => {
          try {
            return (db.prepare(sql).get(...params) as { n: number }).n;
          } catch {
            return 0;
          }
        };
        const removed = {
          sessions: countRows('SELECT count(*) AS n FROM sessions WHERE agent_group_id = ?', id),
          logical_channels: countRows('SELECT count(*) AS n FROM logical_channels WHERE agent_group_id = ?', id),
          learning_frontiers: countRows(
            'SELECT count(*) AS n FROM learning_frontiers WHERE course_key IN (SELECT id FROM logical_channels WHERE agent_group_id = ?)',
            id,
          ),
          agent_destinations_owned: countRows(
            'SELECT count(*) AS n FROM agent_destinations WHERE agent_group_id = ?',
            id,
          ),
          agent_destinations_pointing: countRows(
            'SELECT count(*) AS n FROM agent_destinations WHERE target_type = ? AND target_id = ?',
            'agent',
            id,
          ),
          messaging_group_agents: countRows(
            'SELECT count(*) AS n FROM messaging_group_agents WHERE agent_group_id = ?',
            id,
          ),
          agent_group_members: countRows('SELECT count(*) AS n FROM agent_group_members WHERE agent_group_id = ?', id),
          user_roles: countRows('SELECT count(*) AS n FROM user_roles WHERE agent_group_id = ?', id),
          config_revisions: countRows('SELECT count(*) AS n FROM group_config_revisions WHERE agent_group_id = ?', id),
        };

        deleteAgentGroupCascade(id);

        return { deleted: id, removed };
      },
    },
    'instructions-snapshot': {
      access: 'open',
      description:
        'Record the current .agent-instructions/CLAUDE.local.md and CLAUDE.static.md of one group (or all groups) into the private ' +
        'instruction history. Use --id <group-id> to limit it. Files containing a credential are reported and ' +
        'left out of history; their content on disk is not touched.',
      handler: async (args) => {
        const id = typeof args.id === 'string' && args.id.length > 0 ? args.id : undefined;
        const result = snapshotInstructions(id);
        return {
          committed: result?.commit?.changed ?? false,
          commit: result?.commit?.commit ?? null,
          recorded: result?.recorded ?? [],
          skipped: result?.skipped ?? [],
        };
      },
    },
    'instructions-set': {
      access: 'approval',
      description:
        'Operator only: replace one group instruction file from a file on the Host. Use --id <group-id> --file <path> ' +
        '[--static]. Writes .agent-instructions/CLAUDE.local.md, or CLAUDE.static.md with --static. The current file ' +
        'and the new one are both recorded in the instruction history; text the credential scan flags is refused. ' +
        'To undo, write back the earlier version from the history. Running sessions on Codex keep the old text ' +
        'until their next thread.',
      handler: async (args, ctx) => {
        if (ctx.caller !== 'host' || args._origin_session_id !== undefined) {
          throw new Error('instructions-set is for the operator only');
        }
        const id = typeof args.id === 'string' ? args.id : '';
        const file = typeof args.file === 'string' ? args.file : '';
        if (!id || !file) throw new Error('--id and --file are required');
        const content = fs.readFileSync(path.resolve(file), 'utf8');
        if (!content.trim()) throw new Error('Refused: the file is empty');
        return setGroupInstructions(id, args.static === true ? 'static' : 'local', content);
      },
    },
    restart: {
      access: 'approval',
      description:
        'Restart containers for a group. Use --id <group-id> [--rebuild] [--message <text>]. ' +
        'From inside a container, --id is auto-filled and only the calling session is restarted. ' +
        '--rebuild rebuilds the container image first (required for package changes). ' +
        '--message sets an on-wake instruction for the fresh container to act on when it starts — ' +
        'use this when you need to continue after the restart (e.g. verify a new tool works, notify the user). ' +
        'Without --message, the container stops and only starts again on the next user message.',
      handler: async (args, ctx) => {
        const id = (args.id as string) || (ctx.caller === 'agent' ? ctx.agentGroupId : undefined);
        if (!id) throw new Error('--id is required');
        if (args.rebuild) {
          await cliHost.get().containers.buildGroupImage(id);
        }
        const message = args.message as string | undefined;

        const scopedSessionId =
          ctx.caller === 'agent' ? ctx.sessionId : (args._origin_session_id as string | undefined);
        if (scopedSessionId) {
          cliHost.get().containers.restartSession(id, scopedSessionId, 'restarted via ncl', message);
          return { restarted: 1, rebuilt: !!args.rebuild };
        }

        const count = cliHost.get().containers.restartGroup(id, 'restarted via ncl', message);
        return { restarted: count, rebuilt: !!args.rebuild };
      },
    },
    'config get': {
      access: 'open',
      description: 'Show the container config for a group. Use --id <group-id>.',
      handler: async (args, ctx) => {
        const { id } = requireConfig(args);
        const config = presentConfig(id);
        if (ctx.caller !== 'host') return config;
        const sessionId = args.session_id as string | undefined;
        const session = sessionId ? getSession(sessionId) : undefined;
        if (sessionId && (!session || session.agent_group_id !== id))
          throw new Error('Session does not belong to this group');
        let selected;
        try {
          selected = resolveRuntimeRoute(config.runtime_routes, session?.runtime_route_id);
        } catch (error) {
          if (!(error instanceof RuntimeRouteConfigurationError)) throw error;
          return {
            ...config,
            connection: {
              error: error.reason,
              message: error.message,
              route_id: session?.runtime_route_id ?? null,
              session_id: sessionId ?? null,
              route_effect: 'selected-for-next-container-start',
            },
          };
        }
        return {
          ...config,
          connection: {
            ...getModelConnections().describe(
              channelRuntime(selected.route.channel),
              routeAuth(selected.route).mode,
              selected.route.outlet,
            ),
            model: selected.route.model,
            route_id: selected.id,
            session_id: sessionId ?? null,
            route_effect: 'selected-for-next-container-start',
          },
        };
      },
    },
    'config update': {
      access: 'approval',
      description:
        'Update container config scalar fields. Changes are saved but do NOT take effect until you run `ncl groups restart`. ' +
        'Update the default Runtime Route with --channel (codex-oauth, codex-api-key, claude-oauth or claude-api-key), --model and, for an api-key channel, --outlet. ' +
        'A group without routes requires --channel and --model (and --outlet for api-key) to create its first route, named primary. ' +
        'Use --service-tier fast or default for a Codex channel. ' +
        'Use --mcp-tools <json-array> to select built-in MCP tools, [] for none, or all to clear the selection.',
      handler: async (args, ctx) => {
        const { id } = requireConfig(args);

        const updates: GroupConfigPatch = {};
        let cliScopeUpdate: string | undefined;
        let effortUpdate: string | undefined;
        const channelUpdate = args.channel as string | undefined;
        const modelUpdate = args.model as string | undefined;
        const outletUpdate = args.outlet as string | undefined;
        const serviceTierUpdate = args['service-tier'] ?? args.service_tier;
        const mcpToolsRaw = args['mcp-tools'] ?? args.mcp_tools;
        const hasRouteUpdate =
          channelUpdate !== undefined ||
          modelUpdate !== undefined ||
          outletUpdate !== undefined ||
          serviceTierUpdate !== undefined;
        if (args.effort !== undefined) {
          effortUpdate = String(args.effort);
          if (!EFFORT_VALUES.has(effortUpdate)) {
            throw new Error(`--effort must be one of: ${[...EFFORT_VALUES].join(', ')}`);
          }
        }
        const imageTagUpdate = args.image_tag as string | undefined;
        if (args.assistant_name !== undefined) updates.assistantName = args.assistant_name as string;
        if (args.max_messages_per_prompt !== undefined)
          updates.maxMessagesPerPrompt = Number(args.max_messages_per_prompt);
        if (args['cli-scope'] !== undefined || args.cli_scope !== undefined) {
          const scope = (args['cli-scope'] ?? args.cli_scope) as string;
          if (!['disabled', 'group', 'global'].includes(scope)) {
            throw new Error('--cli-scope must be one of: disabled, group, global');
          }
          cliScopeUpdate = scope;
        }
        let mcpTools: string[] | null | undefined;
        if (mcpToolsRaw !== undefined) {
          if (mcpToolsRaw === 'all') {
            mcpTools = null;
          } else {
            try {
              const parsed = JSON.parse(String(mcpToolsRaw)) as unknown;
              if (!Array.isArray(parsed) || parsed.some((tool) => typeof tool !== 'string' || tool.trim() === '')) {
                throw new Error('not a JSON array of non-empty strings');
              }
              if (new Set(parsed).size !== parsed.length) throw new Error('contains duplicate names');
              mcpTools = parsed;
            } catch (error) {
              throw new Error(`--mcp-tools must be all or a JSON array of non-empty unique strings: ${String(error)}`);
            }
          }
        }
        if (
          Object.keys(updates).length === 0 &&
          cliScopeUpdate === undefined &&
          imageTagUpdate === undefined &&
          !hasRouteUpdate &&
          mcpTools === undefined &&
          effortUpdate === undefined
        ) {
          throw new Error('Nothing to update — provide runtime route fields or another supported scalar');
        }

        if (imageTagUpdate !== undefined) setAgentGroupImageTag(id, imageTagUpdate);
        if (cliScopeUpdate !== undefined) updates.cliScope = cliScopeUpdate as ContainerConfig['cliScope'];
        if (effortUpdate !== undefined) updates.effort = effortUpdate;
        if (mcpTools !== undefined) updates.mcpTools = mcpTools;
        if (Object.keys(updates).length > 0) saveFromCli(id, cliActor(ctx), 'ncl groups config update', updates);
        if (hasRouteUpdate) {
          const stored = getGroupConfig(id)?.runtimeRoutes;
          const routes = stored ? parseRuntimeRoutesConfig(stored) : null;
          const routeId = routes?.defaultRoute ?? 'primary';
          const current = routes?.routes[routeId];
          if (!current && (!channelUpdate?.trim() || !modelUpdate?.trim())) {
            throw new Error(
              'First Runtime Route requires --channel and --model (api-key channels also require --outlet)',
            );
          }
          const channel = channelUpdate?.trim().toLowerCase() || current?.channel;
          if (!isRuntimeChannel(channel)) throw new Error(`--channel must be one of: ${RUNTIME_CHANNELS.join(', ')}`);
          const model = modelUpdate?.trim() || current?.model;
          if (!model) throw new Error('--model must be non-empty');
          const apiKey = channel.endsWith('-api-key');
          if (!apiKey && outletUpdate !== undefined) throw new Error('--outlet is valid only with an api-key channel');
          const outlet = apiKey ? outletUpdate?.trim() || current?.outlet : undefined;
          const codex = channelRuntime(channel) === 'codex';
          const runtimeRoutes = parseRuntimeRoutesConfig({
            defaultRoute: routeId,
            routes: {
              ...routes?.routes,
              [routeId]: {
                channel,
                model,
                ...(outlet !== undefined ? { outlet } : {}),
                ...(serviceTierUpdate !== undefined
                  ? { serviceTier: serviceTierUpdate }
                  : codex && current?.serviceTier !== undefined
                    ? { serviceTier: current.serviceTier }
                    : {}),
              },
            },
          });
          saveFromCli(id, cliActor(ctx), `ncl groups config update runtime route ${routeId}`, { runtimeRoutes });
        }

        return presentConfig(id);
      },
    },
    'config add-mcp-server': {
      access: 'approval',
      description:
        'Add an MCP server to a group. Requires `ncl groups restart` to take effect. ' +
        'Use --id <group-id> --name <server-name> with either ' +
        '--command <cmd> [--args <json-array>] [--env <json-object>] or ' +
        '--url <https-url, or http for localhost/127.0.0.1/[::1]> [--type http|streamableHttp|streamable-http] [--headers <json-object>]. ' +
        'Either form accepts an optional --instructions <text>: always-in-context Markdown the host ' +
        'folds into a `.claude-fragments/mcp-<name>.md` CLAUDE.md import on every spawn (claude-md-compose.ts) ' +
        '— no restart-time templating system needed, unlike a separately maintained prepend file.',
      handler: async (args) => {
        const id = args.id as string;
        if (!id) throw new Error('--id is required');
        const name = args.name as string;
        if (!name) throw new Error('--name is required');
        const command = args.command as string | undefined;
        const url = args.url as string | undefined;
        if (!command && !url) throw new Error('Provide either --command or --url');
        if (command && url) throw new Error('Use only one of --command or --url');
        const instructions = args.instructions as string | undefined;

        const servers: Record<string, McpServerConfig> = { ...requireConfig(args).config.mcpServers };
        let candidate: McpServerConfig;
        if (url) {
          const type = (args.type as string | undefined) ?? 'http';
          if (!['http', 'streamableHttp', 'streamable-http'].includes(type)) {
            throw new Error('--type must be http, streamableHttp, or streamable-http');
          }
          candidate = {
            type: type as 'http' | 'streamableHttp',
            url,
            headers: args.headers ? (JSON.parse(args.headers as string) as Record<string, string>) : {},
            ...(instructions ? { instructions } : {}),
          };
        } else {
          candidate = {
            command: command!,
            args: args.args ? (JSON.parse(args.args as string) as string[]) : [],
            env: args.env ? (JSON.parse(args.env as string) as Record<string, string>) : {},
            ...(instructions ? { instructions } : {}),
          };
        }
        const validationError = validateMcpServerConfig(name, candidate);
        if (validationError) throw new Error(validationError);
        servers[name] = candidate;
        saveFromCli(id, 'cli', `ncl groups config add-mcp-server ${name}`, { mcpServers: servers });

        return { added: name, servers };
      },
    },
    'config remove-mcp-server': {
      access: 'approval',
      description:
        'Remove an MCP server from a group. Requires `ncl groups restart` to take effect. Use --id <group-id> --name <server-name>.',
      handler: async (args) => {
        const id = args.id as string;
        if (!id) throw new Error('--id is required');
        const name = args.name as string;
        if (!name) throw new Error('--name is required');

        const servers: Record<string, McpServerConfig> = { ...requireConfig(args).config.mcpServers };
        if (!servers[name]) throw new Error(`MCP server "${name}" not found`);
        delete servers[name];
        saveFromCli(id, 'cli', `ncl groups config remove-mcp-server ${name}`, { mcpServers: servers });

        return { removed: name };
      },
    },
    'config add-mount': {
      access: 'approval',
      description:
        'Mount a host directory into a group. Requires `ncl groups restart` to take effect. ' +
        'Use --id <group-id> --host-path <absolute-dir> [--container-path <relative-path>] [--readwrite]. ' +
        '--container-path defaults to the host directory basename and is relative to /workspace/extra/. ' +
        'Read-only unless --readwrite is given. The path must pass the mount allowlist ' +
        '(mount-allowlist.json in the selected installation configuration directory); see the manage-mounts skill to change it. ' +
        'Run `ncl groups config get --id <group-id>` to list the mounts a group already has.',
      handler: async (args, ctx) => {
        const id = args.id as string;
        if (!id) throw new Error('--id is required');
        const hostPath = args.host_path as string | undefined;
        if (!hostPath) throw new Error('--host-path is required');
        const containerPath = ((args.container_path as string | undefined) ?? path.basename(hostPath)).trim();
        if (!containerPath) throw new Error('--container-path resolved to an empty path');
        const readonly = !booleanFlag(args.readwrite, 'readwrite');

        const current = { configured: requireConfig(args).config.additionalMounts };

        const validation = validateMount({ hostPath, containerPath, readonly });
        if (!validation.allowed) throw new Error(validation.reason);

        const kept = current.configured.filter((mount) => mount.containerPath !== containerPath);
        const firstNested = kept.findIndex((mount) => mount.containerPath.startsWith(`${containerPath}/`));
        const entry = { hostPath, containerPath, readonly };
        const additionalMounts =
          firstNested === -1 ? [...kept, entry] : [...kept.slice(0, firstNested), entry, ...kept.slice(firstNested)];

        saveFromCli(id, cliActor(ctx), `ncl groups config add-mount ${containerPath}`, { additionalMounts });

        return {
          added: { hostPath, containerPath, readonly },
          replaced: kept.length !== current.configured.length,
          additional_mounts: additionalMounts,
          effective: 'next-spawn',
        };
      },
    },
    'config remove-mount': {
      access: 'approval',
      description:
        'Remove a mount from a group. Requires `ncl groups restart` to take effect. ' +
        'Use --id <group-id> and --container-path <relative-path> or --host-path <absolute-dir>. ' +
        'A mount the knowledge-base template requires is reasserted on the next spawn.',
      handler: async (args, ctx) => {
        const id = args.id as string;
        if (!id) throw new Error('--id is required');
        const containerPath = args.container_path as string | undefined;
        const hostPath = args.host_path as string | undefined;
        if (!containerPath && !hostPath) throw new Error('Provide --container-path or --host-path');
        if (containerPath && hostPath) throw new Error('Use only one of --container-path or --host-path');

        const current = { configured: requireConfig(args).config.additionalMounts };

        const matches = (mount: { hostPath: string; containerPath: string }): boolean =>
          containerPath ? mount.containerPath === containerPath : mount.hostPath === hostPath;
        const removed = current.configured.filter(matches);
        if (removed.length === 0) {
          throw new Error(
            `No mount matching ${containerPath ? `--container-path ${containerPath}` : `--host-path ${hostPath}`}`,
          );
        }
        const additionalMounts = current.configured.filter((mount) => !matches(mount));

        saveFromCli(id, cliActor(ctx), `ncl groups config remove-mount ${containerPath ?? hostPath}`, {
          additionalMounts,
        });

        return { removed, additional_mounts: additionalMounts, effective: 'next-spawn' };
      },
    },
    'config add-package': {
      access: 'approval',
      description:
        'Add a package to a group. Requires `ncl groups restart --rebuild` to take effect. Use --id <group-id> and --apt <pkg> or --npm <pkg>.',
      handler: async (args) => {
        const { id, config } = requireConfig(args);

        const apt = args.apt as string | undefined;
        const npm = args.npm as string | undefined;
        if (!apt && !npm) throw new Error('Provide --apt <pkg> or --npm <pkg>');

        const packages: GroupConfigPatch = {};
        const currentApt = config.packages.apt;
        const currentNpm = config.packages.npm;
        if (apt && !currentApt.includes(apt)) packages.packagesApt = [...currentApt, apt];
        if (npm && !currentNpm.includes(npm)) packages.packagesNpm = [...currentNpm, npm];
        if (Object.keys(packages).length > 0) saveFromCli(id, 'cli', 'ncl groups config add-package', packages);

        return {
          added: { apt: apt || null, npm: npm || null },
          note: 'Image rebuild required for packages to take effect. Use install_packages from the agent or rebuild manually.',
        };
      },
    },
    'config remove-package': {
      access: 'approval',
      description:
        'Remove a package from a group. Requires `ncl groups restart --rebuild` to take effect. Use --id <group-id> and --apt <pkg> or --npm <pkg>.',
      handler: async (args) => {
        const { id, config } = requireConfig(args);

        const apt = args.apt as string | undefined;
        const npm = args.npm as string | undefined;
        if (!apt && !npm) throw new Error('Provide --apt <pkg> or --npm <pkg>');

        const packages: GroupConfigPatch = {};
        if (apt) packages.packagesApt = config.packages.apt.filter((p) => p !== apt);
        if (npm) packages.packagesNpm = config.packages.npm.filter((p) => p !== npm);
        saveFromCli(id, 'cli', 'ncl groups config remove-package', packages);

        return {
          removed: { apt: apt || null, npm: npm || null },
          note: 'Image rebuild required for package changes to take effect.',
        };
      },
    },
  },
};
