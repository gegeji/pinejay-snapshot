import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');

describe('WhatsApp installer manifest', () => {
  it('keeps lifecycle authentication local while allowing only adapter files from origin/channels', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'setup/manifests/whatsapp-install.json'), 'utf8')) as {
      version: number;
      remoteFiles: string[];
      retiredRemoteFiles: string[];
      localLifecycleFiles: string[];
    };

    expect(manifest).toEqual({
      version: 2,
      remoteFiles: ['src/core/channels/whatsapp.ts'],
      retiredRemoteFiles: ['setup/groups.ts'],
      localLifecycleFiles: ['setup/whatsapp-auth.ts', 'setup/whatsapp-auth-contract.ts'],
    });
    expect(manifest.remoteFiles).not.toContain('setup/whatsapp-auth.ts');
    expect(manifest.remoteFiles).not.toContain('setup/whatsapp-auth-contract.ts');
    expect(fs.readFileSync(path.join(root, 'setup/index.ts'), 'utf8')).not.toContain("'whatsapp-auth':");

    for (const scriptPath of ['setup/install-whatsapp.sh', 'setup/add-whatsapp.sh']) {
      const source = fs.readFileSync(path.join(root, scriptPath), 'utf8');
      expect(source).toContain('scripts/install-whatsapp-channel.ts');
      expect(source).toContain('--preflight');
      expect(source).toContain('--private-worker');
      expect(source).not.toContain('git show');
      expect(source).not.toContain('setup/groups.ts');
      expect(source.indexOf('--preflight')).toBeLessThan(source.indexOf('nanoclaw_prepare_lifecycle_build'));
    }
    const installer = fs.readFileSync(path.join(root, 'scripts/install-whatsapp-channel.ts'), 'utf8');
    expect(installer).toContain('MaintenanceFileTransaction');
    expect(installer).toContain("['fetch', 'origin', 'channels']");
    expect(installer).toContain("['show', `${revision}:${relativePath}`]");
    expect(installer).toContain("['rev-parse', '--verify', `${CHANNEL_REVISION}^{commit}`]");
  });
});
