import { describe, it, expect, vi } from 'vitest';

import { tryInterceptUndo } from './router-hook.js';

describe('tryInterceptUndo', () => {
  it('returns true and calls undo when message trim ∈ {撤销,撤回,不要,undo}', async () => {
    const undo = vi.fn().mockResolvedValue({ undone_rule_ids: ['fb-x'], message: '已撤销' });
    const ack = vi.fn();
    for (const text of ['撤销', '  撤销  ', '撤回', '不要', 'undo', 'UNDO', 'Undo']) {
      undo.mockClear();
      ack.mockClear();
      const handled = await tryInterceptUndo({ text, channel: 'tg', user_id: 'u', undo, ack });
      expect(handled).toBe(true);
      expect(undo).toHaveBeenCalledTimes(1);
      expect(ack).toHaveBeenCalledWith('已撤销');
    }
  });

  it('returns false (passes through) for non-matching text', async () => {
    const undo = vi.fn();
    const ack = vi.fn();
    const handled = await tryInterceptUndo({
      text: '撤销那条 LEGO 的规则',
      channel: 'tg',
      user_id: 'u',
      undo,
      ack,
    });
    expect(handled).toBe(false);
    expect(undo).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
  });

  it('returns false for empty / whitespace-only text', async () => {
    const undo = vi.fn();
    const ack = vi.fn();
    for (const text of ['', '   ', '\n']) {
      undo.mockClear();
      ack.mockClear();
      const handled = await tryInterceptUndo({ text, channel: 'tg', user_id: 'u', undo, ack });
      expect(handled).toBe(false);
      expect(undo).not.toHaveBeenCalled();
    }
  });
});
