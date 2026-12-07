import { describe, expect, it } from 'vitest';

import { supportedLocales } from '../../shared/i18n/messages.js';
import { voiceCaption } from './caption.js';
import { unavailableNotice, voiceReplyCopy } from './copy.js';

describe('voice reply copy', () => {
  it('renders the approved Chinese copy by default', () => {
    expect(voiceReplyCopy('voiceReply.reread.label')).toBe('使用“表现力”模式重新朗读');
    expect(voiceReplyCopy('voiceReply.reread.running')).toBe('正在重新朗读…');
    expect(voiceReplyCopy('voiceReply.reread.done')).toBe('已经重新朗读');
    expect(voiceReplyCopy('voiceReply.reread.budget')).toBe('本月“表现力”模式 API额度已用完， 将于下月 1 日恢复');
    expect(voiceReplyCopy('voiceReply.reread.failed')).toBe('重读失败，可再试一次');
    expect(voiceReplyCopy('voiceReply.notice.expressiveBudget')).toBe('本月表现力额度已用完，改用标准音色');
    expect(voiceReplyCopy('voiceReply.notice.expressiveUnconfigured')).toBe('表现力语音未配置，改用标准音色');
    expect(voiceReplyCopy('voiceReply.notice.standardBudget')).toBe('⚠️ 本月语音额度已用完，改为发送文字。');
    expect(voiceReplyCopy('voiceReply.notice.synthesisFailed')).toBe('⚠️ 语音合成失败，改为发送文字。');
    expect(unavailableNotice('原因。')).toBe('⚠️ 语音回复不可用，改为发送文字。原因。');
    expect(voiceCaption('expressive', '短句。')).toBe('*表现力：*「短句。」');
  });

  it('has the copy in every published locale without the middle dot', () => {
    for (const locale of supportedLocales) {
      const label = voiceReplyCopy('voiceReply.reread.label', locale);
      expect(label).not.toBe('voiceReply.reread.label');
      expect(label).not.toContain('·');
      expect(unavailableNotice('X', locale)).toContain('X');
    }
    expect(voiceReplyCopy('voiceReply.reread.label', 'en')).toBe('Read again in Expressive mode');
  });
});
