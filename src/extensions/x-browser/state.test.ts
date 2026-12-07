import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeXState, xStateRevision } from './state.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
describe('X credential rotation', () => {
  it('an older reader cannot overwrite a newly saved login', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'x-state-'));
    directories.push(directory);
    const file = path.join(directory, 'state.json');
    fs.writeFileSync(file, '{"login":"old"}');
    const revision = xStateRevision(file);
    writeXState(file, { login: 'new' });
    expect(writeXState(file, { login: 'old-refresh' }, revision)).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ login: 'new' });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(directory)).toEqual(['state.json']);
  });
  it('refreshes an unchanged login atomically', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'x-state-'));
    directories.push(directory);
    const file = path.join(directory, 'state.json');
    fs.writeFileSync(file, '{}');
    expect(writeXState(file, { refreshed: true }, xStateRevision(file))).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ refreshed: true });
  });
});
