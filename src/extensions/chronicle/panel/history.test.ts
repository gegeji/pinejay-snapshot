import { beforeEach, describe, expect, it, vi } from 'vitest';

const mgByPlatform = vi.fn();
const findSession = vi.fn();

vi.mock('../../../shared/db/messaging-groups.js', () => ({
  getMessagingGroupByPlatform: (...args: unknown[]) => mgByPlatform(...args),
}));
vi.mock('../../../shared/db/sessions.js', () => ({
  findSessionForAgent: (...args: unknown[]) => findSession(...args),
}));

import { reconstructConversation } from './history.js';

describe('reconstructConversation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mgByPlatform.mockReturnValue({ id: 'mg-1' });
    findSession.mockReturnValue({ id: 'sess-1' });
  });

  it("maps the session's chat turns to transcript rows", () => {
    const chatTurns = vi.fn(() => [
      { role: 'user' as const, text: '本月有哪些事件？', timestamp: '2026-05-30T10:00:00.000Z' },
      { role: 'assistant' as const, text: '共 3 件。', timestamp: '2026-05-30T10:00:05.000Z' },
    ]);
    expect(reconstructConversation('thread-1', chatTurns)).toEqual([
      { role: 'user', content: '本月有哪些事件？', timestamp: '2026-05-30T10:00:00.000Z' },
      { role: 'assistant', content: '共 3 件。', timestamp: '2026-05-30T10:00:05.000Z' },
    ]);
    expect(chatTurns).toHaveBeenCalledWith('chronicle_web_agent', 'sess-1');
  });

  it('returns nothing before the conversation has a session', () => {
    const chatTurns = vi.fn();
    findSession.mockReturnValue(undefined);
    expect(reconstructConversation('thread-1', chatTurns)).toEqual([]);
    mgByPlatform.mockReturnValue(undefined);
    expect(reconstructConversation('thread-1', chatTurns)).toEqual([]);
    expect(chatTurns).not.toHaveBeenCalled();
  });
});
