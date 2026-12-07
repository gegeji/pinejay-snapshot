import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: `/tmp/nanoclaw-widget-prompts-test-${process.pid}` };
});

import { closeDb, getDb } from '../../shared/db/index.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { openInboundDb, writeOutboundDirect } from '../../core/session/session-manager.js';
import { createWidget } from './db.js';
import { createWidgetPrompts } from './prompts.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TEST_DIR = `/tmp/nanoclaw-widget-prompts-test-${process.pid}`;
const GROUP = 'widget_prompt_group';

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  createAgentGroup({
    id: GROUP,
    name: 'w',
    folder: GROUP,
    created_at: '2026-10-01T00:00:00Z',
  });
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

function setup() {
  const wake = vi.fn(async () => true);
  const host = createHostCapabilities({ wake });
  const { sessionId } = host.sessions.resolve(GROUP, { kind: 'backend' });
  let next = 0;
  const prompts = createWidgetPrompts(getDb(), {
    agent: host.agent,
    sessions: host.sessions,
    newMessageId: () => `msg-prompt-${++next}`,
    now: () => new Date('2026-10-01T08:00:00.000Z'),
  });
  const widget = createWidget(getDb(), { agentGroupId: GROUP, sessionId, html: '<div></div>' });
  const setStatus = (id: string, status: string) => {
    const db = openInboundDb(GROUP, sessionId);
    try {
      db.prepare('UPDATE messages_in SET status = ? WHERE id = ?').run(status, id);
    } finally {
      db.close();
    }
  };
  return { host, wake, sessionId, prompts, widget, setStatus };
}

describe('Widget page prompts', () => {
  it('writes the prompt as the session user and wakes the session', async () => {
    const { host, wake, sessionId, prompts, widget } = setup();
    await host.agent.notify(GROUP, sessionId, {
      id: 'in-user',
      kind: 'chat',
      content: JSON.stringify({
        schema: 'nanoclaw.inbound.v1',
        sender: { user_id: 'telegram:42' },
        text: 'map please',
      }),
    });
    wake.mockClear();

    expect(await prompts.route({ widgetId: widget.id, sessionId, text: 'zoom in' })).toBe(true);
    expect(wake).toHaveBeenCalledWith(sessionId, expect.any(String));
    const db = openInboundDb(GROUP, sessionId);
    try {
      const row = db.prepare("SELECT channel_type, content FROM messages_in WHERE id = 'msg-prompt-1'").get() as {
        channel_type: string;
        content: string;
      };
      expect(row.channel_type).toBe('widget');
      expect(JSON.parse(row.content)).toEqual({
        userId: 'telegram:42',
        text: 'zoom in',
        sourceKind: 'widget_prompt',
        widgetId: widget.id,
      });
    } finally {
      db.close();
    }
  });

  it('is idle before any prompt and pending while the prompt itself is unprocessed', async () => {
    const { sessionId, prompts, widget } = setup();
    expect(await prompts.status({ widgetId: widget.id, sessionId })).toEqual({ status: 'idle', requestedAt: null });
    await prompts.route({ widgetId: widget.id, sessionId, text: 'next step' });
    expect(await prompts.status({ widgetId: widget.id, sessionId })).toEqual({
      status: 'pending',
      requestedAt: '2026-10-01T08:00:00.000Z',
    });
  });

  it('does not count another reply in the same turn as handling the prompt', async () => {
    const { sessionId, prompts, widget, setStatus } = setup();
    await prompts.route({ widgetId: widget.id, sessionId, text: 'next step' });
    setStatus('msg-prompt-1', 'processing');
    writeOutboundDirect(GROUP, sessionId, {
      id: 'out-other',
      kind: 'chat',
      platformId: 'telegram:1',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ text: 'answer to an earlier message' }),
    });
    expect((await prompts.status({ widgetId: widget.id, sessionId })).status).toBe('pending');
  });

  it('counts a completed turn that sent no text as handled', async () => {
    const { sessionId, prompts, widget, setStatus } = setup();
    await prompts.route({ widgetId: widget.id, sessionId, text: 'just update the state' });
    setStatus('msg-prompt-1', 'completed');
    expect((await prompts.status({ widgetId: widget.id, sessionId })).status).toBe('idle');
  });

  it('reports an unknown widget as not routed', async () => {
    const { sessionId, prompts } = setup();
    expect(await prompts.route({ widgetId: `widget_${'0'.repeat(32)}`, sessionId, text: 'x' })).toBe(false);
  });
});
