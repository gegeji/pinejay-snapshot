import { createHash, randomBytes } from 'node:crypto';

import type { AgentCredentialCheck, AgentCredentialIdentity } from '../../shared/runtime-board/agent-credentials.js';

export type LocalBrowserAuthMode = 'credentials' | 'legacy';

export const AGENT_BROWSER_SESSION_PATH = '/api/agent-browser-session';

export const PANEL_REQUEST_HEADER = 'x-nanoclaw-panel-request';

const SESSION_TOKEN_PREFIX = 'nbs_';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 256;

export function resolveLocalBrowserAuthMode(
  raw: string | undefined,
  publicEntranceConfigured: boolean,
): LocalBrowserAuthMode {
  const value = raw?.trim() ?? '';
  if (value === 'credentials' || value === 'legacy') return value;
  if (value === '') return publicEntranceConfigured ? 'credentials' : 'legacy';
  throw new Error(`NANOCLAW_PANEL_LOCAL_BROWSER_AUTH must be credentials or legacy, got ${value}`);
}

export function agentBrowserSessionCookieName(port: number): string {
  return `nanoclaw_agent_session_${port}`;
}

export function serializeAgentBrowserSessionCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;
}

export interface BrowserSessionIdentity extends AgentCredentialIdentity {
  readonly internal: boolean;
}

export type BrowserSessionLookup =
  | { kind: 'valid'; identity: BrowserSessionIdentity }
  | { kind: 'revoked'; identity: BrowserSessionIdentity }
  | { kind: 'unknown' };

interface StoredSession {
  readonly identity: BrowserSessionIdentity;
  readonly credential: string | null;
  readonly expiresAt: number;
}

export interface AgentBrowserSessions {
  issue(credential: string, identity: AgentCredentialIdentity): { token: string; expiresAt: number };
  issueInternal(name: string): string;
  lookup(token: string): BrowserSessionLookup;
  readonly ttlSeconds: number;
}

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createAgentBrowserSessions(deps: {
  verify: (secret: string) => AgentCredentialCheck;
  now?: () => number;
}): AgentBrowserSessions {
  const now = deps.now ?? Date.now;
  const sessions = new Map<string, StoredSession>();
  const newToken = () => `${SESSION_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const store = (token: string, session: StoredSession) => {
    while (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions].find(([, entry]) => !entry.identity.internal);
      if (!oldest) break;
      sessions.delete(oldest[0]);
    }
    sessions.set(digest(token), session);
  };
  return {
    ttlSeconds: SESSION_TTL_MS / 1000,
    issue(credential, identity) {
      const token = newToken();
      const expiresAt = now() + SESSION_TTL_MS;
      store(token, { identity: { ...identity, internal: false }, credential, expiresAt });
      return { token, expiresAt };
    },
    issueInternal(name) {
      const token = newToken();
      store(token, {
        identity: { id: name, name, scope: 'read', actorId: `host:${name}`, internal: true },
        credential: null,
        expiresAt: Number.POSITIVE_INFINITY,
      });
      return token;
    },
    lookup(token) {
      if (!token.startsWith(SESSION_TOKEN_PREFIX)) return { kind: 'unknown' };
      const key = digest(token);
      const session = sessions.get(key);
      if (!session) return { kind: 'unknown' };
      if (session.expiresAt <= now()) {
        sessions.delete(key);
        return { kind: 'unknown' };
      }
      if (session.credential === null) return { kind: 'valid', identity: session.identity };
      const check = deps.verify(session.credential);
      if (check.kind !== 'valid') {
        sessions.delete(key);
        return { kind: 'revoked', identity: session.identity };
      }
      return { kind: 'valid', identity: { ...check.identity, internal: false } };
    },
  };
}

export function publicEntranceLocation(publicOrigin: URL, pathname: string, search: string): string {
  return `${publicOrigin.origin}${pathname}${search}`;
}

export const LOCAL_CREDENTIAL_REQUIRED_TEXT =
  'This local panel address only accepts credentials. People open the panel at its public address; ' +
  'agents send Authorization: Bearer with a panel credential (npa_...), or exchange one at ' +
  `POST ${AGENT_BROWSER_SESSION_PATH} for a browser session.\n`;
