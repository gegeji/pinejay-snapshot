import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { findAutostartDisabledMarker, parsePlistBuddyPrint, readLaunchdPlist } from './plist.js';

afterEach(() => vi.restoreAllMocks());

describe('workflow plist parser', () => {
  it('extracts launchd working directory and program arguments', () => {
    const text = `
Dict {
    WorkingDirectory = /Users/example/Library/Application Support/NanoClaw/runtime-reliability-message-fidelity
    ProgramArguments = Array {
        /Users/example/.nvm/versions/node/v24.12.0/bin/node
        /Users/example/Downloads/NanoClaw/dist/index.js
    }
}
`;

    expect(parsePlistBuddyPrint(text)).toEqual({
      workingDirectory: '/Users/example/Library/Application Support/NanoClaw/runtime-reliability-message-fidelity',
      programArguments: [
        '/Users/example/.nvm/versions/node/v24.12.0/bin/node',
        '/Users/example/Downloads/NanoClaw/dist/index.js',
      ],
    });
  });

  it('finds the explicit autostart-disabled marker', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-plist-home-'));
    const disabledDir = path.join(home, 'Library', 'LaunchAgents', '_disabled-2026-04-29');
    fs.mkdirSync(disabledDir, { recursive: true });
    const marker = path.join(disabledDir, 'com.nanoclaw.plist.disabled');
    fs.writeFileSync(marker, '<plist />\n');

    expect(findAutostartDisabledMarker(home)).toBe(marker);
  });

  it('finds an installation-scoped autostart-disabled marker', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-plist-scoped-'));
    const disabledDir = path.join(home, 'Library', 'LaunchAgents', '_disabled-policy');
    fs.mkdirSync(disabledDir, { recursive: true });
    const marker = path.join(disabledDir, 'com.nanoclaw.718112d3-78ab-4f5e-8d1a-138d2f5615f0.plist.saved');
    fs.writeFileSync(marker, '<plist />\n');

    expect(findAutostartDisabledMarker(home)).toBe(marker);
  });

  it('fails closed instead of treating EACCES as no marker', () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    expect(() => findAutostartDisabledMarker('/home/test')).toThrow(
      'Cannot establish whether NanoClaw launchd autostart is disabled',
    );
  });

  it('throws before PlistBuddy can create a missing plist path', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-plist-missing-'));
    const missing = path.join(home, 'Library', 'LaunchAgents', 'com.nanoclaw.plist');

    expect(() => readLaunchdPlist(missing)).toThrow(`launchd plist does not exist: ${missing}`);
  });
});
