import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { emailConfigPath, inspectEmailConfig, loadEmailConfig } from './config.js';
import { _testOnly_resetStorageRoots } from '../../shared/storage/roots.js';
import { TEST_STORAGE_SANDBOX_ENV } from '../../shared/storage/test-guard.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { emailHost } from './host-context.js';

emailHost.set(hostInstall);

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(process.env[TEST_STORAGE_SANDBOX_ENV]!, 'nanoclaw-email-config-'));
  fs.mkdirSync(path.join(tmpDir, 'config'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  _testOnly_resetStorageRoots();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('loadEmailConfig', () => {
  it('reads the installation config root by default, independent of the checkout', () => {
    const configRoot = path.join(tmpDir, 'installation-config');
    fs.mkdirSync(configRoot);
    fs.writeFileSync(
      path.join(configRoot, 'email-accounts.yaml'),
      'accounts: []\ndelivery:\n  logical_channel: test-mail\n',
    );
    vi.stubEnv('NANOCLAW_CONFIG_ROOT', configRoot);
    _testOnly_resetStorageRoots();
    expect(emailConfigPath()).toBe(path.join(configRoot, 'email-accounts.yaml'));
    expect(loadEmailConfig().delivery?.logical_channel).toBe('test-mail');
    expect(inspectEmailConfig()).toMatchObject({
      status: 'loaded',
      configPath: path.join(configRoot, 'email-accounts.yaml'),
    });
  });
  it('loads email accounts, urgency rules, and delivery routing from YAML', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'config', 'email-accounts.yaml'),
      `
accounts:
  - id: personal
    type: imap
    label: Personal
    host: imap.example.test
    port: 993
    user: me@example.test
    passwordFile: ~/.mail-pass
    tls: true
urgent_senders:
  - school.example
urgent_keywords:
  - deadline
provider_importance_is_urgent: true
delivery:
  logical_channel: email-digest
`,
    );

    expect(loadEmailConfig(tmpDir)).toEqual({
      accounts: [
        {
          id: 'personal',
          type: 'imap',
          label: 'Personal',
          host: 'imap.example.test',
          port: 993,
          user: 'me@example.test',
          passwordFile: path.join(os.homedir(), '.mail-pass'),
          tls: true,
        },
      ],
      urgent: {
        urgent_senders: ['school.example'],
        urgent_keywords: ['deadline'],
        provider_importance_is_urgent: true,
      },
      delivery: {
        logical_channel: 'email-digest',
      },
    });
  });

  it('returns disabled config when the email accounts file is missing', () => {
    expect(loadEmailConfig(tmpDir)).toEqual({
      accounts: [],
      urgent: {
        urgent_senders: [],
        urgent_keywords: [],
        provider_importance_is_urgent: false,
      },
      delivery: null,
    });
  });
});
