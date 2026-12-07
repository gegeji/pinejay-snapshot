import { requestContainerStopAfterTurn } from './container/container-runner.js';
import { checkRouteCanStart } from './container/runtime-route-check.js';
import { getProviderModelDefaults } from '../shared/config.js';
import { getAgentGroup } from '../shared/db/agent-groups.js';
import { getSessionsByAgentGroup } from '../shared/db/sessions.js';
import { getCurrentGroupConfig, getCurrentGroupConfigRevisionId } from '../shared/groups-host/config-revisions.js';
import { EFFORT_VALUES, type ContainerConfig } from '../shared/groups-host/group-config-contract.js';
import { saveGroupConfig } from '../shared/groups-host/group-config-save.js';
import {
  catalogueDefaultModel,
  catalogueModels,
  catalogueRuntimeOfModel,
  catalogueRuntimes,
} from '../shared/groups-host/runtime-model-catalogue.js';
import {
  parseRuntimeRoutesConfig,
  resolveRuntimeRoute,
  RuntimeRouteConfigurationError,
  channelOf,
  channelRuntime,
  type RuntimeName,
  type RuntimeRoute,
  type RuntimeRoutesConfig,
} from '../shared/groups-host/runtime-routes.js';
import type { HostCommandContext } from '../shared/contracts/host-command.js';
import { log } from '../shared/log.js';
import { listInstalledProviders } from '../shared/providers/provider-container-registry.js';

const REPLY_ERR = 'use-runtime-err';
const REPLY_ACK = 'use-runtime-ack';

let fixedGroups: ReadonlySet<string> = new Set();

export function setFixedRuntimeGroups(agentGroupIds: readonly string[]): void {
  fixedGroups = new Set(agentGroupIds);
}

const RUNTIME_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

function runtimeLabel(runtime: string): string {
  return RUNTIME_LABELS[runtime] ?? runtime;
}

function currentConfig(agentGroupId: string): ContainerConfig {
  if (!getAgentGroup(agentGroupId)) throw new Error(`Unknown agent group: ${agentGroupId}`);
  return (
    getCurrentGroupConfig(agentGroupId)?.config ?? {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
    }
  );
}

function routeRuntime(route: RuntimeRoute | undefined): RuntimeName | undefined {
  return route ? channelRuntime(route.channel) : undefined;
}

function effectiveEffort(config: ContainerConfig, route: RuntimeRoute): string {
  if (channelRuntime(route.channel) === 'codex') return config.codexReasoningEffort ?? config.effort ?? 'xhigh';
  return config.effort ?? '默认';
}

function describe(route: RuntimeRoute, config: ContainerConfig): string {
  return `${runtimeLabel(channelRuntime(route.channel))}，模型 ${route.model}，强度 ${effectiveEffort(config, route)}`;
}

function offeredModels(runtime: string, routes: RuntimeRoutesConfig, installDefault: string | null): string[] {
  const models = [...catalogueModels(runtime)];
  for (const route of Object.values(routes.routes)) {
    if (
      channelRuntime(route.channel) === runtime &&
      !models.some((m) => m.toLowerCase() === route.model.toLowerCase())
    ) {
      models.push(route.model);
    }
  }
  const preferred = catalogueDefaultModel(runtime, installDefault);
  return models.map((model) => (model === preferred ? `${model}（默认）` : model));
}

function optionsText(routes: RuntimeRoutesConfig, installed: string[]): string {
  const defaults: Record<string, string | null> = { ...getProviderModelDefaults() };
  const runtimes = [
    ...new Set([...catalogueRuntimes(), ...Object.values(routes.routes).map((r) => channelRuntime(r.channel))]),
  ].filter((runtime) => installed.includes(runtime));
  const lines = runtimes.map(
    (runtime) => `${runtimeLabel(runtime)}：${offeredModels(runtime, routes, defaults[runtime] ?? null).join('、')}`,
  );
  return [
    ['可选模型：', ...lines].join('\n'),
    `强度：${[...EFFORT_VALUES].join('、')}`,
    '用法：/use_runtime [运行时] [模型] [强度]',
  ].join('\n\n');
}

interface Request {
  runtime?: string;
  model?: string;
  effort?: string;
}

function parseRequest(args: string, knownRuntimes: ReadonlySet<string>): Request | string {
  const tokens = args.toLowerCase().split(/\s+/).filter(Boolean);
  const last = tokens[tokens.length - 1];
  const request: Request = {};
  if (last && EFFORT_VALUES.has(last)) request.effort = tokens.pop();
  if (tokens.length > 2) return '参数太多。';
  if (tokens.length === 2) {
    [request.runtime, request.model] = tokens;
  } else if (tokens.length === 1) {
    if (knownRuntimes.has(tokens[0])) request.runtime = tokens[0];
    else request.model = tokens[0];
  }
  return request;
}

type Target = { reject: string } | { routes: RuntimeRoutesConfig; id: string; route: RuntimeRoute; created: boolean };

function newRouteId(model: string, routes: RuntimeRoutesConfig): string {
  let base = model
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+$/, '');
  if (!/^[a-z]/.test(base)) base = `m-${base}`;
  let id = base;
  for (let n = 2; routes.routes[id]; n += 1) id = `${base}-${n}`;
  return id;
}

function chooseTarget(
  request: Request,
  routes: RuntimeRoutesConfig,
  installed: string[],
  installDefaults: Record<string, string | null>,
): Target {
  const entries = Object.entries(routes.routes);
  const keep = (id: string): Target => ({ routes, id, route: routes.routes[id], created: false });
  if (!request.runtime && !request.model) return keep(routes.defaultRoute);

  let runtime = request.runtime;
  if (!runtime && request.model) {
    runtime =
      routeRuntime(entries.find(([, r]) => r.model.toLowerCase() === request.model)?.[1]) ??
      catalogueRuntimeOfModel(request.model) ??
      undefined;
    if (!runtime) {
      return { reject: `没有找到模型 ${request.model}。` };
    }
  }
  if (!runtime || !installed.includes(runtime)) {
    return { reject: `运行时 ${request.runtime ?? runtime ?? ''} 没有安装。已安装：${installed.join('、')}。` };
  }
  const sameRuntime = entries.filter(([, r]) => channelRuntime(r.channel) === runtime);
  const installDefault = installDefaults[runtime] ?? null;

  let model: string | undefined;
  if (request.model) {
    model =
      sameRuntime.find(([, r]) => r.model.toLowerCase() === request.model)?.[1].model ??
      catalogueModels(runtime).find((m) => m.toLowerCase() === request.model);
    if (!model) {
      return {
        reject: `${runtimeLabel(runtime)} 没有模型 ${request.model}。\n${runtimeLabel(runtime)}：${offeredModels(runtime, routes, installDefault).join('、')}`,
      };
    }
  } else {
    const current = routes.routes[routes.defaultRoute];
    if (channelRuntime(current.channel) === runtime) return keep(routes.defaultRoute);
    if (sameRuntime.length > 1) {
      const models = sameRuntime.map(([, r]) => r.model).join('、');
      return { reject: `这个组里有多个 ${runtimeLabel(runtime)} 模型，请指定一个：${models}。` };
    }
    if (sameRuntime.length === 1) return keep(sameRuntime[0][0]);
    model = catalogueDefaultModel(runtime, installDefault) ?? undefined;
    if (!model) return { reject: `${runtimeLabel(runtime)} 没有默认模型，请同时写出模型名。` };
  }

  const matching = sameRuntime.filter(([, r]) => r.model === model);
  if (matching.length > 0) {
    return keep(matching.find(([id]) => id === routes.defaultRoute)?.[0] ?? matching[0][0]);
  }
  const id = newRouteId(model, routes);
  const route: RuntimeRoute = { channel: channelOf(runtime as RuntimeName, 'oauth'), model };
  return { routes: { ...routes, routes: { ...routes.routes, [id]: route } }, id, route, created: true };
}

function startRefusal(route: RuntimeRoute, error: RuntimeRouteConfigurationError): string {
  const runtime = channelRuntime(route.channel);
  const subject = `${runtimeLabel(runtime)} 模型 ${route.model}`;
  if (route.outlet && error.reason === 'unknown-api-outlet') {
    return `${subject} 用的 API 出口 ${route.outlet} 没有登记。`;
  }
  if (route.outlet && error.reason === 'incompatible-api-outlet') {
    return `${subject} 用的 API 出口 ${route.outlet} 和 ${runtimeLabel(runtime)} 的协议不一致。`;
  }
  return `${subject} 现在启动不了：${error.message}`;
}

async function run(ctx: HostCommandContext): Promise<void> {
  const agentGroupId = ctx.agentGroup.id;
  ctx.session();
  if (fixedGroups.has(agentGroupId)) {
    ctx.reply('这个组不支持切换运行时。', REPLY_ERR);
    return;
  }
  const config = currentConfig(agentGroupId);
  if (!config.runtimeRoutes) throw new Error('这个组还没有运行时配置，先用 ncl groups config update 设置。');
  const routes = parseRuntimeRoutesConfig(config.runtimeRoutes);
  const current = routes.routes[routes.defaultRoute];
  const installed = listInstalledProviders();

  if (!ctx.args.trim()) {
    ctx.reply(`当前：${describe(current, config)}。\n\n${optionsText(routes, installed)}`, 'use-runtime-list');
    return;
  }

  const known = new Set([
    ...installed,
    ...catalogueRuntimes(),
    ...Object.values(routes.routes).map((r) => channelRuntime(r.channel)),
  ]);
  const request = parseRequest(ctx.args, known);
  if (typeof request === 'string') {
    ctx.reply(`没有切换：${request}\n\n${optionsText(routes, installed)}`, REPLY_ERR);
    return;
  }
  const target = chooseTarget(request, routes, installed, { ...getProviderModelDefaults() });
  if ('reject' in target) {
    ctx.reply(`没有切换：${target.reject}\n\n${optionsText(routes, installed)}`, REPLY_ERR);
    log.info('/use_runtime rejected', { agentGroupId, args: ctx.args });
    return;
  }

  const routeChanged = target.id !== routes.defaultRoute;
  const effortChanged = request.effort !== undefined && request.effort !== config.effort;
  if (!routeChanged && !effortChanged) {
    ctx.reply(`已经是 ${describe(current, config)}，没有改动。`, REPLY_ACK);
    return;
  }

  if (routeChanged) {
    const nextRoutes = { ...target.routes, defaultRoute: target.id };
    try {
      checkRouteCanStart(resolveRuntimeRoute(nextRoutes));
    } catch (err) {
      if (!(err instanceof RuntimeRouteConfigurationError)) throw err;
      ctx.reply(`没有切换：${startRefusal(target.route, err)}`, REPLY_ERR);
      log.info('/use_runtime refused by the start check', { agentGroupId, args: ctx.args, reason: err.reason });
      return;
    }
  }

  saveGroupConfig({
    agentGroupId,
    patch: {
      ...(routeChanged ? { runtimeRoutes: { ...target.routes, defaultRoute: target.id } } : {}),
      ...(effortChanged ? { effort: request.effort } : {}),
    },
    actor: 'unknown',
    source: 'use-runtime',
    reason: `/use_runtime ${ctx.args}`,
    operationId: `use-runtime:${ctx.event.message.id}:${ctx.args.toLowerCase()}`,
    expectedRevisionId: getCurrentGroupConfigRevisionId(agentGroupId),
  });

  let notFollowing = 0;
  for (const session of getSessionsByAgentGroup(agentGroupId)) {
    const pinned = session.runtime_route_id != null;
    if (pinned) notFollowing += 1;
    if (!effortChanged && (!routeChanged || pinned)) continue;
    try {
      requestContainerStopAfterTurn(session.id);
    } catch (err) {
      log.warn('/use_runtime could not ask a container to stop', { sessionId: session.id, err });
    }
  }

  const next: ContainerConfig = effortChanged ? { ...config, effort: request.effort } : config;
  const runtimeChanged = channelRuntime(target.route.channel) !== channelRuntime(current.channel);
  const lines = [`已切换到 ${describe(target.route, next)}。`, '下一条消息起生效，正在写的回复会先完成。'];
  if (target.created) lines.push('这个模型原先不在这个组里，已新增，认证用 OAuth。');
  if (request.effort && effectiveEffort(next, target.route) !== request.effort) {
    lines.push(`这个组的强度固定为 ${effectiveEffort(next, target.route)}，所以 ${request.effort} 没有生效。`);
  }
  if (routeChanged && notFollowing > 0) lines.push(`有 ${notFollowing} 个会话固定了自己的运行时，没有跟着换。`);
  if (runtimeChanged) lines.push('换运行时后的第一条消息会带上这个会话最近的聊天记录，新运行时可以接着聊。');
  ctx.reply(lines.join('\n\n'), REPLY_ACK);
  log.info('/use_runtime switched', { agentGroupId, routeId: target.id, effort: request.effort });
}

export async function useRuntimeHandler(ctx: HostCommandContext): Promise<void> {
  await run(ctx);
}
