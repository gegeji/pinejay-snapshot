import fs from 'fs';
import type { RuntimeRoutesConfig } from '../shared/groups-host/runtime-routes.js';
import { TelegramAdapter } from '@chat-adapter/telegram';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../shared/db/index.js';
import { grantRole } from './permissions/db/user-roles.js';
import { createUser } from './permissions/db/users.js';
import { getDb } from '../shared/db/connection.js';
import { buildSlashCommandInbound } from './channels/chat-sdk-bridge.js';
import { telegramCommandContext } from './channels/telegram.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  requestContainerStopAfterTurn: vi.fn().mockReturnValue(true),
}));

vi.mock('./delivery/delivery-prompt.js', () => ({ requestPromptDelivery: vi.fn() }));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-router-use-runtime' };
});

const TEST_DIR = '/tmp/nanoclaw-test-router-use-runtime';

function now(): string {
  return new Date().toISOString();
}

function seedWiring(agentGroupId: string, messagingGroupId: string, platformId: string): void {
  createAgentGroup({
    id: agentGroupId,
    name: 'Test Agent',
    folder: agentGroupId,
    created_at: now(),
  });
  createMessagingGroup({
    id: messagingGroupId,
    channel_type: 'telegram',
    platform_id: platformId,
    name: 'test-dm',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createMessagingGroupAgent({
    id: `mga-${agentGroupId}`,
    messaging_group_id: messagingGroupId,
    agent_group_id: agentGroupId,
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 100,
    created_at: now(),
  });
}

function seedUser(handle: string, isOwner: boolean): void {
  createUser({ id: handle, kind: 'telegram', display_name: handle, created_at: now() });
  if (isOwner) {
    grantRole({ user_id: handle, role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });
  }
}

let messageCounter = 0;

async function telegramCommandEvent(chatId: number, senderHandle: string, text: string): Promise<object> {
  const adapter = Object.create(TelegramAdapter.prototype) as TelegramAdapter;
  Object.defineProperty(adapter, 'userName', { value: 'example_bot' });
  Object.defineProperty(adapter, 'fetchMessage', { value: undefined });
  const entityLength = /^\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]+)?/.exec(text)![0].length;
  messageCounter += 1;
  const raw = {
    message_id: messageCounter,
    date: Math.floor(Date.now() / 1000),
    chat: { id: chatId, type: 'private' },
    from: { id: 1000000001, is_bot: false, first_name: 'Example' },
    text,
    entities: [{ type: 'bot_command', offset: 0, length: entityLength }],
  };
  const parsed = (
    adapter as unknown as { parseSlashCommand(m: unknown): { command: string; text: string } | null }
  ).parseSlashCommand(raw)!;
  const user = { userId: senderHandle, userName: 'example', fullName: 'Example', isBot: false, isMe: false };
  const inbound = await buildSlashCommandInbound(
    { adapter: adapter as never, command: parsed.command, text: parsed.text, user, raw },
    telegramCommandContext(raw)!,
  );
  return {
    channelType: 'telegram',
    platformId: `telegram:${chatId}`,
    threadId: null,
    message: {
      id: inbound.id,
      kind: inbound.kind,
      content: JSON.stringify({ ...(inbound.content as object), sender: senderHandle, senderId: senderHandle }),
      timestamp: now(),
    },
  };
}

beforeEach(async () => {
  const { routerHostCommands } = await import('./router.js');
  const { installHostCommands } = await import('../shared/host-ops/command-gate.js');
  installHostCommands(routerHostCommands);
  const { setFixedRuntimeGroups } = await import('./use-runtime-command.js');
  setFixedRuntimeGroups([]);
});

describe('/use_runtime admin command', () => {
  let groupCounter = 0;

  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  const codexOnly: RuntimeRoutesConfig = {
    defaultRoute: 'primary',
    routes: { primary: { channel: 'codex-oauth', model: 'gpt-6.1-sol' } },
  };
  const withTwoClaudeModels: RuntimeRoutesConfig = {
    defaultRoute: 'primary',
    routes: {
      primary: { channel: 'codex-oauth', model: 'gpt-6.1-sol' },
      opus: { channel: 'claude-oauth', model: 'claude-opus-5-5' },
      sonnet: { channel: 'claude-oauth', model: 'claude-sonnet-4-6' },
    },
  };

  async function group(runtimeRoutes: RuntimeRoutesConfig | null = codexOnly) {
    const { routeInbound } = await import('./router.js');
    const { requestContainerStopAfterTurn } = await import('./container/container-runner.js');
    const { saveGroupConfig } = await import('../shared/groups-host/group-config-save.js');
    const { getCurrentGroupConfig, getCurrentGroupConfigRevisionId } =
      await import('../shared/groups-host/config-revisions.js');
    const { readHostOutboundPending } = await import('./session/session-manager.js');
    const stop = requestContainerStopAfterTurn as ReturnType<typeof vi.fn>;

    groupCounter += 1;
    const id = `ag-runtime-${groupCounter}`;
    const chatId = 3000 + groupCounter;
    const owner = `telegram:owner_${groupCounter}`;
    seedWiring(id, `mg-runtime-${groupCounter}`, `telegram:${chatId}`);
    seedUser(owner, true);
    if (runtimeRoutes) {
      saveGroupConfig({
        agentGroupId: id,
        patch: { runtimeRoutes },
        actor: 'test',
        source: 'test',
        reason: 'seed',
        operationId: `seed-${id}`,
        expectedRevisionId: getCurrentGroupConfigRevisionId(id),
      });
    }
    const sessionId = () =>
      (getDb().prepare('SELECT id FROM sessions WHERE agent_group_id = ?').get(id) as { id: string }).id;

    return {
      id,
      sessionId,
      async say(text: string, sender = owner) {
        stop.mockClear();
        const before = getDb().prepare('SELECT COUNT(*) AS n FROM sessions WHERE agent_group_id = ?').get(id) as {
          n: number;
        };
        await routeInbound((await telegramCommandEvent(chatId, sender, text)) as never);
        const replies =
          before.n === 0 && !sessionExists(id)
            ? []
            : readHostOutboundPending(id, sessionId()).map((entry) => JSON.parse(entry.message.content).text as string);
        return {
          config: getCurrentGroupConfig(id)?.config,
          stoppedSessions: stop.mock.calls.map((call) => call[0] as string),
          lastReply: replies[replies.length - 1],
        };
      },
    };
  }

  function sessionExists(agentGroupId: string): boolean {
    return getDb().prepare('SELECT 1 FROM sessions WHERE agent_group_id = ?').get(agentGroupId) !== undefined;
  }

  it.each(['/use_runtime claude', '/use-runtime claude', '/USE_RUNTIME Claude'])(
    'switches a Codex-only group to the catalogue default Claude model on %j',
    async (text) => {
      const g = await group();
      const result = await g.say(text);

      const routes = result.config!.runtimeRoutes!;
      expect(routes.defaultRoute).toBe('claude-opus-5-5');
      expect(routes.routes['claude-opus-5-5']).toEqual({ channel: 'claude-oauth', model: 'claude-opus-5-5' });
      expect(routes.routes.primary.model).toBe('gpt-6.1-sol');
      expect(result.lastReply).toContain('已切换到 Claude，模型 claude-opus-5-5');
      expect(result.lastReply).not.toMatch(/route/i);
      expect(result.stoppedSessions).toEqual([g.sessionId()]);
    },
  );

  it('lists the current choice and the models without changing anything', async () => {
    const g = await group();
    const result = await g.say('/use_runtime');
    expect(result.lastReply).toContain('当前：Codex，模型 gpt-6.1-sol');
    expect(result.lastReply).toContain('claude-sonnet-4-6');
    expect(result.lastReply).toContain('gpt-6-luna');
    expect(result.config!.runtimeRoutes!.defaultRoute).toBe('primary');
    expect(result.stoppedSessions).toEqual([]);
  });

  it('switches to a named model, and finds the runtime of a model given alone', async () => {
    const g = await group();
    let result = await g.say('/use_runtime claude claude-sonnet-4-6 high');
    expect(result.config!.runtimeRoutes!.defaultRoute).toBe('claude-sonnet-4-6');
    expect(result.config!.effort).toBe('high');
    expect(result.lastReply).toContain('模型 claude-sonnet-4-6，强度 high');

    result = await g.say('/use_runtime gpt-6-luna');
    expect(result.config!.runtimeRoutes!.routes['gpt-6-luna'].channel).toBe('codex-oauth');
    expect(result.config!.runtimeRoutes!.routes['gpt-6-luna'].model).toBe('gpt-6-luna');
    expect(result.config!.runtimeRoutes!.defaultRoute).toBe('gpt-6-luna');
  });

  it('derives a valid route id from a model name with dots', async () => {
    const g = await group();
    const result = await g.say('/use_runtime gpt-5.6-sol');
    expect(result.config!.runtimeRoutes!.defaultRoute).toBe('gpt-5-6-sol');
    expect(result.config!.runtimeRoutes!.routes['gpt-5-6-sol'].model).toBe('gpt-5.6-sol');
  });

  it('uses the only Claude model the group has, and asks when it has several', async () => {
    const one = await group({
      defaultRoute: 'primary',
      routes: { ...codexOnly.routes, opus: withTwoClaudeModels.routes.opus },
    } as never);
    const used = await one.say('/use_runtime claude');
    expect(used.config!.runtimeRoutes!.defaultRoute).toBe('opus');
    expect(Object.keys(used.config!.runtimeRoutes!.routes)).toEqual(['primary', 'opus']);

    const many = await group(withTwoClaudeModels as never);
    const asked = await many.say('/use_runtime claude');
    expect(asked.lastReply).toContain('没有切换');
    expect(asked.lastReply).toContain('claude-opus-5-5、claude-sonnet-4-6');
    expect(asked.config!.runtimeRoutes!.defaultRoute).toBe('primary');
    expect(asked.stoppedSessions).toEqual([]);
  });

  it('changes only the effort, for every session including one pinned to a route', async () => {
    const g = await group(withTwoClaudeModels as never);
    await g.say('/use_runtime');
    const pinned = g.sessionId();
    getDb().prepare("UPDATE sessions SET runtime_route_id = 'opus' WHERE id = ?").run(pinned);

    const result = await g.say('/use_runtime HIGH');
    expect(result.config!.effort).toBe('high');
    expect(result.config!.runtimeRoutes!.defaultRoute).toBe('primary');
    expect(result.stoppedSessions).toEqual([pinned]);
  });

  it('leaves a session pinned to a route running, and says so, when the default changes', async () => {
    const g = await group(withTwoClaudeModels as never);
    await g.say('/use_runtime');
    getDb().prepare("UPDATE sessions SET runtime_route_id = 'opus' WHERE id = ?").run(g.sessionId());

    const result = await g.say('/use_runtime claude claude-sonnet-4-6');
    expect(result.config!.runtimeRoutes!.defaultRoute).toBe('sonnet');
    expect(result.stoppedSessions).toEqual([]);
    expect(result.lastReply).toContain('有 1 个会话固定了自己的运行时');
  });

  it('says the chat history comes along only when the runtime changes', async () => {
    const g = await group({
      defaultRoute: 'primary',
      routes: { ...codexOnly.routes, opus: withTwoClaudeModels.routes.opus },
    } as never);
    const moved = await g.say('/use_runtime claude');
    expect(moved.lastReply).toContain('最近的聊天记录');
    const sameRuntime = await g.say('/use_runtime claude claude-sonnet-4-6');
    expect(sameRuntime.lastReply).toContain('已切换到 Claude，模型 claude-sonnet-4-6');
    expect(sameRuntime.lastReply).not.toContain('最近的聊天记录');
  });

  it('reports no change when the group already runs that choice', async () => {
    const g = await group();
    const result = await g.say('/use_runtime codex gpt-6.1-sol');
    expect(result.lastReply).toContain('没有改动');
    expect(result.stoppedSessions).toEqual([]);
  });

  it('rejects a model the catalogue and the group do not know, listing the options', async () => {
    const g = await group();
    const unknownModel = await g.say('/use_runtime claude gpt-6-luna');
    expect(unknownModel.lastReply).toContain('Claude 没有模型 gpt-6-luna');
    expect(unknownModel.lastReply).toContain('claude-opus-5-5（默认）');
    expect(unknownModel.config!.runtimeRoutes!.defaultRoute).toBe('primary');

    const unknownName = await g.say('/use_runtime nonexistent');
    expect(unknownName.lastReply).toContain('没有找到模型 nonexistent');

    const uninstalled = await g.say('/use_runtime nosuchruntime some-model');
    expect(uninstalled.lastReply).toContain('没有安装');
    expect(uninstalled.stoppedSessions).toEqual([]);
    expect(Object.keys(uninstalled.config!.runtimeRoutes!.routes)).toEqual(['primary']);
  });

  it('keeps a group whose extension fixes its runtime unchanged', async () => {
    const g = await group();
    const { setFixedRuntimeGroups } = await import('./use-runtime-command.js');
    setFixedRuntimeGroups([g.id]);
    const result = await g.say('/use_runtime claude');
    expect(result.lastReply).toBe('这个组不支持切换运行时。');
    expect(result.config!.runtimeRoutes!.defaultRoute).toBe('primary');
    expect(result.stoppedSessions).toEqual([]);
  });

  it('tells the sender when the command fails, instead of only logging', async () => {
    const g = await group(null);
    const result = await g.say('/use_runtime claude');
    expect(result.lastReply).toContain('命令 /use_runtime 没有执行成功');
  });

  it('refuses a switch the container could not start on, before saving anything', async () => {
    const { setOutletRegistry } = await import('./container/runtime-route-check.js');
    const g = await group({
      defaultRoute: 'primary',
      routes: {
        ...codexOnly.routes,
        sonnet: { channel: 'claude-api-key', model: 'claude-sonnet-4-6', outlet: 'codex-main' },
      },
    } as never);
    setOutletRegistry({
      outlets: new Map([
        [
          'codex-main',
          {
            id: 'codex-main',
            upstream: 'https://codex-main.example.test',
            authEnvVar: 'OPENAI_API_KEY',
            protocolFamily: 'openai',
            rpmLimit: null,
            fallbackOutletId: null,
          },
        ],
      ]),
    });
    try {
      const result = await g.say('/use_runtime claude claude-sonnet-4-6');
      expect(result.lastReply).toContain('没有切换');
      expect(result.lastReply).toContain('codex-main');
      expect(result.lastReply).not.toContain('已切换');
      expect(result.config!.runtimeRoutes!.defaultRoute).toBe('primary');
      expect(result.stoppedSessions).toEqual([]);
    } finally {
      setOutletRegistry(undefined);
    }
  });

  it('marks a command reply as a host reply and asks for it to be delivered promptly', async () => {
    const { requestPromptDelivery } = await import('./delivery/delivery-prompt.js');
    const { readHostOutboundPending } = await import('./session/session-manager.js');
    const g = await group();
    vi.mocked(requestPromptDelivery).mockClear();

    await g.say('/use_runtime');

    const queued = readHostOutboundPending(g.id, g.sessionId());
    expect(queued).toHaveLength(1);
    expect(JSON.parse(queued[0]!.message.content)).toMatchObject({ host_command_reply: true });
    expect(requestPromptDelivery).toHaveBeenCalledTimes(1);
    expect(requestPromptDelivery).toHaveBeenCalledWith(g.sessionId());
  });

  it('separates the paragraphs of a switch confirmation with a blank line', async () => {
    const g = await group();
    const result = await g.say('/use_runtime claude');
    const paragraphs = result.lastReply!.split('\n\n');
    expect(paragraphs[0]).toContain('已切换到 Claude');
    expect(paragraphs[1]).toContain('下一条消息起生效');
    expect(result.lastReply).not.toMatch(/[^\n]\n[^\n]/);
  });

  it('keeps the current choice, the model list and the usage line apart in the list reply', async () => {
    const g = await group();
    const result = await g.say('/use_runtime');
    const paragraphs = result.lastReply!.split('\n\n');
    expect(paragraphs[0]).toMatch(/^当前：/);
    expect(paragraphs[1]).toMatch(/^可选模型：\n/);
    expect(paragraphs[paragraphs.length - 1]).toMatch(/^用法：/);
  });

  it('denies a sender without a role, asks for the denial to be delivered promptly and changes nothing', async () => {
    const { requestPromptDelivery } = await import('./delivery/delivery-prompt.js');
    const g = await group();
    seedUser('telegram:stranger', false);
    vi.mocked(requestPromptDelivery).mockClear();
    const result = await g.say('/use_runtime claude', 'telegram:stranger');
    expect(requestPromptDelivery).toHaveBeenCalledWith(g.sessionId());
    expect(result.lastReply).toBe('这个操作只有管理员可以用。');
    expect(result.config!.runtimeRoutes!.defaultRoute).toBe('primary');
    expect(result.stoppedSessions).toEqual([]);
  });
});
