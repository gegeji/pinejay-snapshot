import { mkdtemp, mkdir, readFile, writeFile, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { prepareClaudeDesktop } from './claude-desktop.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('isolates MIME handlers and secret storage, preserving app data and the ordinary account defaults on reconnect', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'desktop-test-'));
  roots.push(home);
  await mkdir(path.join(home, '.config'));
  const defaults = path.join(home, '.config/mimeapps.list');
  await writeFile(defaults, '[Default Applications]\nx-scheme-handler/https=existing-browser.desktop;\n');
  const first = await prepareClaudeDesktop(path.join(home, 'run-one'), home, {
    DISPLAY: ':123',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/synthetic/bus',
  });
  const configFile = path.join(first.env.XDG_CONFIG_HOME, 'app-owned-state');
  await writeFile(configFile, 'synthetic-state');
  const next = await prepareClaudeDesktop(path.join(home, 'run-two'), home, { DISPLAY: ':124' });
  expect(await readFile(configFile, 'utf8')).toBe('synthetic-state');
  expect(next.env.XDG_DATA_HOME).toBe(first.env.XDG_DATA_HOME);
  expect(next.env.XDG_CONFIG_HOME).toBe(first.env.XDG_CONFIG_HOME);
  expect(await readFile(defaults, 'utf8')).toContain('existing-browser.desktop');
  expect((first.env as NodeJS.ProcessEnv).DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/synthetic/bus');
  for (const directory of [first.env.XDG_CONFIG_HOME, first.env.XDG_DATA_HOME, first.env.XDG_RUNTIME_DIR]) {
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
  }
  const applications = path.join(home, 'run-two/share/applications');
  expect(await readFile(path.join(applications, 'pinejay-claude-desktop.desktop'), 'utf8')).toContain(
    `Exec="${home}/.local/bin/claude-desktop" --ozone-platform=x11 --password-store=gnome-libsecret %u`,
  );
  const opener = await readFile(next.env.BROWSER, 'utf8');
  expect(opener).toContain('/usr/bin/google-chrome-stable');
  expect(opener).toContain('--password-store=gnome-libsecret');
  expect(opener).not.toMatch(/--no-sandbox|--password-store=basic/);
});
