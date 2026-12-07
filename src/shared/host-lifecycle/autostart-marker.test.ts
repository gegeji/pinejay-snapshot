import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { findAutostartDisabledMarker } from './autostart-marker.js';

const roots: string[] = [];

function home(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-autostart-marker-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('autostart marker policy', () => {
  it('treats an explicitly missing LaunchAgents directory as no archived marker', () => {
    expect(findAutostartDisabledMarker(home())).toBeNull();
  });

  it.each(['nanoclaw', 'pinejay'])('recognizes a %s installation-scoped archived plist', (brand) => {
    const root = home();
    const disabled = path.join(root, 'Library', 'LaunchAgents', '_disabled-policy');
    const marker = path.join(disabled, `com.${brand}.718112d3-78ab-4f5e-8d1a-138d2f5615f0.plist.saved`);
    fs.mkdirSync(disabled, { recursive: true });
    fs.writeFileSync(marker, 'disabled');
    expect(findAutostartDisabledMarker(root)).toBe(marker);
  });

  it.each(['EACCES', 'EIO'])('fails closed when LaunchAgents returns %s', (code) => {
    const error = Object.assign(new Error(code), { code });
    expect(() =>
      findAutostartDisabledMarker('/home/test', {
        readDir: () => {
          throw error;
        },
      }),
    ).toThrow('Cannot determine NanoClaw autostart policy');
  });

  it('fails closed when one disabled marker directory cannot be enumerated', () => {
    const root = home();
    const launchAgents = path.join(root, 'Library', 'LaunchAgents');
    const disabled = path.join(launchAgents, '_disabled-private');
    fs.mkdirSync(disabled, { recursive: true });
    expect(() =>
      findAutostartDisabledMarker(root, {
        readDir: (directory) => {
          if (directory === disabled) throw Object.assign(new Error('denied'), { code: 'EACCES' });
          return fs.readdirSync(directory, { withFileTypes: true });
        },
      }),
    ).toThrow(disabled);
  });
});
