import { describe, expect, it } from 'vitest';

import { CHANNEL_INSTALL_SKILL, inferChannelTypeFromJid, splitUserId, userIdFromJid } from './jid.js';

describe('inferChannelTypeFromJid', () => {
  it('reads WhatsApp DM vs group from the JID suffix', () => {
    expect(inferChannelTypeFromJid('15551234567@s.whatsapp.net')).toEqual({
      channel_type: 'whatsapp',
      is_group: 0,
    });
    expect(inferChannelTypeFromJid('123456789-160000000@g.us')).toEqual({
      channel_type: 'whatsapp',
      is_group: 1,
    });
  });

  it('treats a negative Telegram chat id as a group and a positive one as a DM', () => {
    expect(inferChannelTypeFromJid('tg:-1001234567890')).toEqual({ channel_type: 'telegram', is_group: 1 });
    expect(inferChannelTypeFromJid('tg:987654321')).toEqual({ channel_type: 'telegram', is_group: 0 });
  });

  it('maps every other known prefix to its channel', () => {
    const cases: Array<[string, string]> = [
      ['dc:1234', 'discord'],
      ['imsg:+15551234567', 'imessage'],
      ['imessage:+15551234567', 'imessage'],
      ['email:someone@example.com', 'resend'],
      ['matrix:!room:example.org', 'matrix'],
      ['linear:ISS-1', 'linear'],
      ['github:owner/repo#1', 'github'],
      ['webex:room', 'webex'],
      ['gchat:spaces/AAA', 'gchat'],
      ['wechat:wxid_abc', 'wechat'],
      ['teams:19:meeting', 'teams'],
    ];
    for (const [jid, channel] of cases) {
      expect(inferChannelTypeFromJid(jid).channel_type, jid).toBe(channel);
    }
  });

  it('returns unknown rather than guessing for unrecognized formats', () => {
    expect(inferChannelTypeFromJid('12345').channel_type).toBe('unknown');
    expect(inferChannelTypeFromJid('').channel_type).toBe('unknown');
    expect(inferChannelTypeFromJid('sms:+15551234567').channel_type).toBe('unknown');
  });

  it('leaves a Slack JID unknown with no install skill, since Slack support was removed', () => {
    expect(inferChannelTypeFromJid('slack:C0123').channel_type).toBe('unknown');
    expect(CHANNEL_INSTALL_SKILL.slack).toBeUndefined();
  });

  it('has an install skill for every channel it can infer', () => {
    const inferable = [
      '15551234567@s.whatsapp.net',
      'tg:1',
      'dc:1',
      'imsg:+1',
      'email:a@b.c',
      'matrix:!r:s',
      'linear:A-1',
      'github:o/r#1',
      'webex:r',
      'gchat:spaces/A',
      'wechat:w',
      'teams:19:x',
    ];
    for (const jid of inferable) {
      const { channel_type } = inferChannelTypeFromJid(jid);
      expect(CHANNEL_INSTALL_SKILL[channel_type], channel_type).toBeTruthy();
    }
  });
});

describe('userIdFromJid', () => {
  it('normalizes a WhatsApp DM JID into a phone user id with a leading +', () => {
    expect(userIdFromJid('15551234567@s.whatsapp.net')).toBe('phone:+15551234567');
    expect(userIdFromJid('+15551234567@s.whatsapp.net')).toBe('phone:+15551234567');
  });

  it('strips the v1 prefix so the id matches what the channel derives at runtime', () => {
    expect(userIdFromJid('tg:987654321')).toBe('telegram:987654321');
    expect(userIdFromJid('dc:1234')).toBe('discord:1234');
  });

  it('keeps already-namespaced ids untouched', () => {
    expect(userIdFromJid('slack:U0123')).toBe('slack:U0123');
    expect(userIdFromJid('email:someone@example.com')).toBe('email:someone@example.com');
    expect(userIdFromJid('matrix:@a:example.org')).toBe('matrix:@a:example.org');
    expect(userIdFromJid('teams:19:meeting')).toBe('teams:19:meeting');
  });

  it('preserves colons inside an iMessage handle', () => {
    expect(userIdFromJid('imessage:a:b')).toBe('imessage:a:b');
    expect(userIdFromJid('imsg:+15551234567')).toBe('imessage:+15551234567');
  });

  it('keeps a group JID routable instead of inventing a phone number', () => {
    expect(userIdFromJid('123-160@g.us')).toBe('whatsapp:123-160@g.us');
  });

  it('falls back to a phone id for bare @-style JIDs and to unknown otherwise', () => {
    expect(userIdFromJid('15551234567@c.us')).toBe('phone:+15551234567');
    expect(userIdFromJid('nonsense')).toBe('unknown:nonsense');
  });
});

describe('splitUserId', () => {
  it('splits on the first colon so handles may contain colons', () => {
    expect(splitUserId('telegram:987654321')).toEqual({ kind: 'telegram', handle: '987654321' });
    expect(splitUserId('matrix:@a:example.org')).toEqual({ kind: 'matrix', handle: '@a:example.org' });
  });

  it('reports unknown kind when there is no namespace', () => {
    expect(splitUserId('987654321')).toEqual({ kind: 'unknown', handle: '987654321' });
  });
});
