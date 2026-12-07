import { describe, it, expect } from 'vitest';
import type { SwitchableChannel } from './index.js';
import {
  parseChCommand,
  formatList,
  formatSwitch,
  formatNotFound,
  formatAmbiguous,
  formatIndexOutOfRange,
  formatNoChannels,
  formatHelp,
} from './wechat-ch-command.js';

function channel(index: number, name: string, isCurrent = false): SwitchableChannel {
  return { index, name, id: `lc-${index}`, agentGroupId: `ag-${index}`, createdAt: '2099-01-0' + index, isCurrent };
}

describe('parseChCommand', () => {
  it('recognizes bare /ch case-insensitively', () => {
    expect(parseChCommand('/ch')).toEqual({ kind: 'list' });
    expect(parseChCommand('/CH')).toEqual({ kind: 'list' });
    expect(parseChCommand('  /Ch  ')).toEqual({ kind: 'list' });
  });

  it('recognizes /ch <selector>', () => {
    expect(parseChCommand('/ch work')).toEqual({ kind: 'switch', selector: 'work' });
    expect(parseChCommand('/CH personal')).toEqual({ kind: 'switch', selector: 'personal' });
    expect(parseChCommand('  /ch  research  ')).toEqual({ kind: 'switch', selector: 'research' });
    expect(parseChCommand('/ch 12')).toEqual({ kind: 'switch', selector: '12' });
  });

  it('recognizes /ch help', () => {
    expect(parseChCommand('/ch help')).toEqual({ kind: 'help' });
    expect(parseChCommand('/CH help')).toEqual({ kind: 'help' });
  });

  it('returns null for non-/ch text', () => {
    expect(parseChCommand('hello')).toBeNull();
    expect(parseChCommand('/check status')).toBeNull();
    expect(parseChCommand('/channel work')).toBeNull();
    expect(parseChCommand('')).toBeNull();
    expect(parseChCommand('  ')).toBeNull();
  });

  it('preserves case in the argument', () => {
    expect(parseChCommand('/ch Work')).toEqual({ kind: 'switch', selector: 'Work' });
  });

  it('keeps spaces, Chinese and punctuation in the argument', () => {
    expect(parseChCommand('/ch web qa 3')).toEqual({ kind: 'switch', selector: 'web qa 3' });
    expect(parseChCommand('/ch QA Book: AI Empires')).toEqual({ kind: 'switch', selector: 'QA Book: AI Empires' });
    expect(parseChCommand('/ch 经济学人 · 5/16')).toEqual({ kind: 'switch', selector: '经济学人 · 5/16' });
    expect(parseChCommand('/ch (测试)Are you Gemini')).toEqual({ kind: 'switch', selector: '(测试)Are you Gemini' });
  });
});

describe('formatList', () => {
  it('numbers every channel and marks the current one with *', () => {
    const out = formatList([channel(1, 'web qa 3', true), channel(2, '每日词组')]);
    expect(out).toContain('* 1. web qa 3 (当前)');
    expect(out).toContain('  2. 每日词组');
    expect(out).toMatch(/^当前: 1\. web qa 3/);
    expect(out).toContain('/ch <序号>');
  });

  it('handles no current binding', () => {
    const out = formatList([channel(1, 'work')]);
    expect(out).toMatch(/^当前: \(未绑定\)/);
    expect(out).toContain('  1. work');
  });

  it('delegates to formatNoChannels when channel list is empty', () => {
    expect(formatList([])).toContain('/manage-channels');
  });
});

describe('formatSwitch', () => {
  it('formats a fresh switch', () => {
    expect(formatSwitch({ ok: true, previous: null, current: 'work', unchanged: false })).toBe('已绑定到 work');
  });

  it('formats an overwrite', () => {
    expect(formatSwitch({ ok: true, previous: 'work', current: 'personal', unchanged: false })).toBe(
      '已绑定到 personal（之前: work）',
    );
  });

  it('formats no-op (already on target)', () => {
    expect(formatSwitch({ ok: true, previous: 'work', current: 'work', unchanged: true })).toBe('已经在 work');
  });
});

describe('formatNotFound', () => {
  it('lists only the suggestions plus a pointer to the full list', () => {
    const out = formatNotFound('web qa 4', [channel(3, 'web qa 3')], 72);
    expect(out).toContain('"web qa 4"');
    expect(out).toContain('3. web qa 3');
    expect(out).toContain('全部 72 个');
    expect(out.split('\n')).toHaveLength(4);
  });

  it('cuts a long echoed input to 80 characters', () => {
    const out = formatNotFound('长'.repeat(500), [], 3);
    expect(out.split('\n')[0]).toBe(`没有 logical_channel "${'长'.repeat(80)}…"。`);
  });

  it('omits the suggestion block when nothing is close', () => {
    const out = formatNotFound('zzz', [], 72);
    expect(out).not.toContain('相近');
    expect(out).toContain('/ch');
  });

  it('falls back to formatNoChannels when no channels exist', () => {
    expect(formatNotFound('nope', [], 0)).toContain('/manage-channels');
  });
});

describe('formatAmbiguous', () => {
  it('lists numbered candidates and says nothing was switched', () => {
    const out = formatAmbiguous('TE-20990101', [channel(4, 'TE-20990101'), channel(5, 'TE-20990101', true)]);
    expect(out).toContain('"TE-20990101" 匹配到 2 个');
    expect(out).toContain('没有切换');
    expect(out).toContain('4. TE-20990101（创建于 2099-01-04）');
    expect(out).toContain('5. TE-20990101（创建于 2099-01-05，当前）');
  });
});

describe('formatIndexOutOfRange', () => {
  it('states the valid range', () => {
    expect(formatIndexOutOfRange(99, 5)).toContain('共 5 个');
  });
});

describe('formatNoChannels', () => {
  it('points at /manage-channels', () => {
    expect(formatNoChannels()).toContain('/manage-channels');
  });
});

describe('formatHelp', () => {
  it('shows the command forms', () => {
    const out = formatHelp();
    expect(out).toMatch(/列出/);
    expect(out).toContain('/ch <name>');
    expect(out).toContain('/ch <n>');
    expect(out).toContain('/ch #<n>');
    expect(out).toMatch(/help 的渠道/);
    expect(out).toMatch(/help/);
  });
});
