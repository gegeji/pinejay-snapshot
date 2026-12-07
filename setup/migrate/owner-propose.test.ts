import { describe, expect, it } from 'vitest';

import { proposeOwner, type RegisteredGroupLite, type V1Allowlist } from './owner-propose.js';

function group(jid: string, isMain: boolean, channel = 'telegram'): RegisteredGroupLite {
  return { jid, is_main: isMain, inferred_channel_type: channel };
}

describe('proposeOwner env precedence', () => {
  it('takes OWNER_USER_ID verbatim as the highest-confidence source', () => {
    const proposal = proposeOwner(
      { OWNER_USER_ID: 'telegram:987654321', OWNER_JID: 'tg:111', OWNER_PHONE: '15550000000' },
      [group('tg:222', true)],
      null,
    );
    expect(proposal).toEqual({
      userId: 'telegram:987654321',
      source: '.env OWNER_USER_ID',
      confidence: 'high',
    });
  });

  it('normalizes OWNER_JID through the JID converter instead of double-prefixing it', () => {
    const proposal = proposeOwner({ OWNER_JID: 'tg:987654321' }, [], null);
    expect(proposal.userId).toBe('telegram:987654321');
    expect(proposal.confidence).toBe('high');
  });

  it('turns a WhatsApp OWNER_JID into the same phone id OWNER_PHONE would produce', () => {
    const fromJid = proposeOwner({ OWNER_JID: '15551234567@s.whatsapp.net' }, [], null);
    const fromPhone = proposeOwner({ OWNER_PHONE: '15551234567' }, [], null);
    expect(fromJid.userId).toBe('phone:+15551234567');
    expect(fromPhone.userId).toBe('phone:+15551234567');
  });

  it('keeps an already-plus-prefixed OWNER_PHONE unchanged', () => {
    expect(proposeOwner({ OWNER_PHONE: '+15551234567' }, [], null).userId).toBe('phone:+15551234567');
  });

  it('prefers OWNER_JID over OWNER_PHONE', () => {
    const proposal = proposeOwner({ OWNER_JID: 'tg:5', OWNER_PHONE: '15551234567' }, [], null);
    expect(proposal.source).toBe('.env OWNER_JID');
  });
});

describe('proposeOwner fallbacks', () => {
  it('falls back to the is_main group at medium confidence so the sequencer confirms it', () => {
    const proposal = proposeOwner({}, [group('tg:1', false), group('tg:987654321', true)], null);
    expect(proposal.userId).toBe('telegram:987654321');
    expect(proposal.confidence).toBe('medium');
    expect(proposal.source).toContain('tg:987654321');
  });

  it('uses a single explicit allowlist entry when there is no is_main row', () => {
    const allowlist: V1Allowlist = {
      chats: { 'tg:-100': { allow: ['tg:987654321'] } },
    };
    const proposal = proposeOwner({}, [group('tg:-100', false)], allowlist);
    expect(proposal.userId).toBe('telegram:987654321');
    expect(proposal.source).toBe('sender-allowlist.json single entry');
    expect(proposal.confidence).toBe('medium');
  });

  it('refuses to guess when the allowlist names more than one sender', () => {
    const allowlist: V1Allowlist = {
      chats: {
        'tg:-100': { allow: ['tg:1', 'tg:2'] },
      },
    };
    const proposal = proposeOwner({}, [], allowlist);
    expect(proposal).toEqual({ userId: null, source: 'none', confidence: 'none' });
  });

  it('ignores wildcard allowlist entries — they name nobody', () => {
    const allowlist: V1Allowlist = { chats: { 'tg:-100': { allow: '*' } } };
    expect(proposeOwner({}, [], allowlist).userId).toBeNull();
  });

  it('counts allowlist entries across chats, so two chats with one sender each stay ambiguous', () => {
    const allowlist: V1Allowlist = {
      chats: {
        'tg:-100': { allow: ['tg:1'] },
        'tg:-200': { allow: ['tg:2'] },
      },
    };
    expect(proposeOwner({}, [], allowlist).userId).toBeNull();
  });

  it('returns a null proposal when nothing at all is available', () => {
    expect(proposeOwner({}, [], null)).toEqual({ userId: null, source: 'none', confidence: 'none' });
  });
});
