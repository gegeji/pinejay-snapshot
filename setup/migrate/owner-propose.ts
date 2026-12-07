import { userIdFromJid } from './jid.js';

export interface OwnerProposal {
  userId: string | null;
  source: string;
  confidence: 'high' | 'medium' | 'low' | 'none';
}

export interface RegisteredGroupLite {
  jid: string;
  is_main: boolean;
  inferred_channel_type: string;
}

interface AllowlistChat {
  allow: '*' | string[];
}

export interface V1Allowlist {
  default?: AllowlistChat;
  chats?: Record<string, AllowlistChat>;
}

export function proposeOwner(
  env: Record<string, string>,
  registered: RegisteredGroupLite[],
  allowlist: V1Allowlist | null,
): OwnerProposal {
  if (env.OWNER_USER_ID) {
    return { userId: env.OWNER_USER_ID, source: '.env OWNER_USER_ID', confidence: 'high' };
  }
  if (env.OWNER_JID) {
    return { userId: userIdFromJid(env.OWNER_JID), source: '.env OWNER_JID', confidence: 'high' };
  }
  if (env.OWNER_PHONE) {
    const phone = env.OWNER_PHONE.startsWith('+') ? env.OWNER_PHONE : `+${env.OWNER_PHONE}`;
    return { userId: `phone:${phone}`, source: '.env OWNER_PHONE', confidence: 'high' };
  }

  const main = registered.find((r) => r.is_main);
  if (main) {
    return {
      userId: userIdFromJid(main.jid),
      source: `is_main group (${main.jid})`,
      confidence: 'medium',
    };
  }

  if (allowlist?.chats) {
    const explicit: string[] = [];
    for (const entry of Object.values(allowlist.chats)) {
      if (entry && Array.isArray(entry.allow)) {
        for (const v of entry.allow) explicit.push(v);
      }
    }
    if (explicit.length === 1) {
      return {
        userId: userIdFromJid(explicit[0]),
        source: 'sender-allowlist.json single entry',
        confidence: 'medium',
      };
    }
  }

  return { userId: null, source: 'none', confidence: 'none' };
}
