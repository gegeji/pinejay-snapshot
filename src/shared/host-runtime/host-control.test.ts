import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { requestHostShutdown, startHostControlServer } from './host-control.js';
import { createHostProcessIdentity } from './process-identity.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const roots: string[] = [];

function socketPath(): string {
  const root = fs.mkdtempSync('/tmp/nchc-');
  roots.push(root);
  return path.join(root, 'host-control.sock');
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('Host local control socket', () => {
  it('accepts the exact startup nonce and asks the live Host to stop itself', async () => {
    const identity = createHostProcessIdentity(INSTALL_ID);
    let requested = 0;
    const server = await startHostControlServer(socketPath(), identity, () => {
      requested += 1;
    });

    await expect(requestHostShutdown(server.socketPath, identity)).resolves.toMatchObject({
      ok: true,
      state: 'accepted',
      identity,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(requested).toBe(1);
    await server.close();
    expect(fs.existsSync(server.socketPath)).toBe(false);
  });

  it('rejects a nonce copied from a different Host start', async () => {
    const identity = createHostProcessIdentity(INSTALL_ID);
    const server = await startHostControlServer(socketPath(), identity, () => undefined);

    await expect(
      requestHostShutdown(server.socketPath, {
        ...identity,
        startNonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      }),
    ).rejects.toThrow('identity-mismatch');
    await server.close();
  });

  it('refuses to replace a non-socket path', async () => {
    const target = socketPath();
    fs.writeFileSync(target, 'do not replace');
    await expect(
      startHostControlServer(target, createHostProcessIdentity(INSTALL_ID), () => undefined),
    ).rejects.toThrow('not a Unix socket');
    expect(fs.readFileSync(target, 'utf8')).toBe('do not replace');
  });

  it('reports an overlong Unix socket path before trying to bind it', async () => {
    const target = `/tmp/${'a'.repeat(120)}/control.sock`;
    await expect(
      startHostControlServer(target, createHostProcessIdentity(INSTALL_ID), () => undefined),
    ).rejects.toThrow(/supports at most/);
  });
});
