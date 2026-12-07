import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import { panelCredentialCommands } from './panel-credentials.js';

let dir: string;
let file: string;

beforeEach(() => {
  initMigratedTestDb();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-panel-credential-cli-'));
  file = path.join(dir, 'agent-credentials.json');
});

afterEach(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

function command(name: string) {
  const found = panelCredentialCommands(() => file).find((entry) => entry.name === name);
  if (!found) throw new Error(`missing ${name}`);
  return (raw: Record<string, unknown>, ctx: Parameters<typeof found.handler>[1] = { caller: 'host' }) =>
    found.handler(found.parseArgs(raw), ctx);
}

const agent = { caller: 'agent', sessionId: 's', agentGroupId: 'g', messagingGroupId: 'm' } as const;

describe('ncl panel-credentials', () => {
  it('lets only the operator issue, list, revoke and read the audit', async () => {
    for (const [name, raw] of [
      ['panel-credentials-issue', { name: 'bot', scope: 'write' }],
      ['panel-credentials-list', {}],
      ['panel-credentials-revoke', { id: 'abcd1234' }],
      ['panel-credentials-revoke-all', { confirm: true }],
      ['panel-credentials-audit', { id: 'abcd1234' }],
    ] as const) {
      await expect(command(name)(raw, agent)).rejects.toThrow(/Only the operator/);
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  it('issues a credential once, lists it without the secret, and revokes all only with --confirm', async () => {
    const issued = (await command('panel-credentials-issue')({ name: 'bot', scope: 'read' })) as {
      secret: string;
      credential: { id: string };
    };
    expect(issued.secret).toMatch(/^npa_/);
    const listed = (await command('panel-credentials-list')({})) as { credentials: unknown[] };
    expect(JSON.stringify(listed)).not.toContain(issued.secret);
    await expect(command('panel-credentials-revoke-all')({})).rejects.toThrow(/--confirm/);
    const revoked = (await command('panel-credentials-revoke-all')({ confirm: true })) as {
      revoked: { id: string; revokedAt: string | null }[];
    };
    expect(revoked.revoked).toEqual([
      expect.objectContaining({ id: issued.credential.id, revokedAt: expect.any(String) }),
    ]);
    expect(await command('panel-credentials-audit')({ id: issued.credential.id })).toEqual({ requests: [] });
  });
});
