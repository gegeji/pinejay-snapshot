import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import YAML from 'yaml';

import { emailHost } from './host-context.js';
import type { UrgencyConfig } from './urgent.js';

export type EmailAccountConfig =
  | {
      id: string;
      type: 'gmail';
      label: string;
      credentialsDir: string;
    }
  | {
      id: string;
      type: 'outlook-graph';
      label: string;
      user: string;
      clientId: string;
      tenantId: string;
      tokenCachePath: string;
    }
  | {
      id: string;
      type: 'outlook-oauth';
      label: string;
      host: string;
      port: number;
      user: string;
      clientId: string;
      tenantId: string;
      tokenCachePath: string;
    }
  | {
      id: string;
      type: 'imap';
      label: string;
      host: string;
      port: number;
      user: string;
      passwordFile: string;
      tls: boolean;
    };

export interface EmailConfig {
  accounts: EmailAccountConfig[];
  urgent: UrgencyConfig;
  delivery: { logical_channel: string } | null;
}

interface RawEmailConfig {
  accounts?: EmailAccountConfig[];
  urgent_senders?: string[];
  urgent_keywords?: string[];
  provider_importance_is_urgent?: boolean;
  delivery?: { logical_channel?: string } | null;
}

export function emailConfigPath(root?: string): string {
  return root === undefined
    ? emailHost.get().storagePath('config', 'email-accounts.yaml')
    : path.join(root, 'config', 'email-accounts.yaml');
}

export type EmailConfigInspection =
  | { status: 'missing' | 'unparseable'; configPath: string; error: string }
  | { status: 'loaded'; configPath: string; config: EmailConfig };

export function inspectEmailConfig(root?: string): EmailConfigInspection {
  const configPath = emailConfigPath(root);
  if (!fs.existsSync(configPath)) return { status: 'missing', configPath, error: 'file does not exist' };
  try {
    const parsed = YAML.parse(fs.readFileSync(configPath, 'utf8')) as RawEmailConfig | null;
    if (!parsed) return { status: 'unparseable', configPath, error: 'file is empty' };
    return { status: 'loaded', configPath, config: fromRawEmailConfig(parsed) };
  } catch (err) {
    return { status: 'unparseable', configPath, error: err instanceof Error ? err.message : String(err) };
  }
}

export function loadEmailConfig(root?: string): EmailConfig {
  const configPath = emailConfigPath(root);
  if (!fs.existsSync(configPath)) return disabledEmailConfig();

  const parsed = YAML.parse(fs.readFileSync(configPath, 'utf8')) as RawEmailConfig | null;
  if (!parsed) return disabledEmailConfig();
  return fromRawEmailConfig(parsed);
}

function fromRawEmailConfig(parsed: RawEmailConfig): EmailConfig {
  return {
    accounts: (parsed.accounts ?? []).map(resolveAccountPaths),
    urgent: {
      urgent_senders: parsed.urgent_senders ?? [],
      urgent_keywords: parsed.urgent_keywords ?? [],
      provider_importance_is_urgent: parsed.provider_importance_is_urgent === true,
    },
    delivery: parsed.delivery?.logical_channel ? { logical_channel: parsed.delivery.logical_channel } : null,
  };
}

function disabledEmailConfig(): EmailConfig {
  return {
    accounts: [],
    urgent: {
      urgent_senders: [],
      urgent_keywords: [],
      provider_importance_is_urgent: false,
    },
    delivery: null,
  };
}

export function resolveHomePath(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function resolveAccountPaths(account: EmailAccountConfig): EmailAccountConfig {
  switch (account.type) {
    case 'gmail':
      return {
        ...account,
        credentialsDir: resolveHomePath(account.credentialsDir),
      };
    case 'outlook-graph':
    case 'outlook-oauth':
      return {
        ...account,
        tokenCachePath: resolveHomePath(account.tokenCachePath),
      };
    case 'imap':
      return {
        ...account,
        passwordFile: resolveHomePath(account.passwordFile),
      };
  }
}
