import { execFile } from 'node:child_process';
import { mkdir, chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { nativeBrowserArgs, NATIVE_LOGIN_BROWSER } from './browser.js';

const exec = promisify(execFile);
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export async function prepareClaudeDesktop(directory: string, home: string, env: NodeJS.ProcessEnv) {
  const appRoot = path.join(home, '.local/share/pinejay/claude-desktop');
  const config = path.join(appRoot, 'config');
  const data = path.join(appRoot, 'data');
  const applications = path.join(directory, 'share/applications');
  const runtime = path.join(directory, 'session');
  const profile = path.join(appRoot, 'browser');
  const binary = path.join(home, '.local/bin/claude-desktop');
  for (const target of [appRoot, config, data, profile, applications, runtime]) {
    await mkdir(target, { recursive: true, mode: 0o700 });
    await chmod(target, 0o700);
  }
  const opener = path.join(directory, 'open-browser');
  await writeFile(
    opener,
    `#!/bin/sh\nexec ${quote(NATIVE_LOGIN_BROWSER)} ${[...nativeBrowserArgs(profile, undefined), '--password-store=gnome-libsecret'].map(quote).join(' ')} "$@"\n`,
    { mode: 0o700 },
  );
  for (const location of [opener, binary]) {
    if (!/^\/[a-zA-Z0-9_./-]+$/.test(location)) throw new Error('login_desktop_path_invalid');
  }
  await writeFile(
    path.join(applications, 'pinejay-desktop-browser.desktop'),
    `[Desktop Entry]\nType=Application\nName=Desktop login browser\nExec="${opener}" %u\nMimeType=x-scheme-handler/http;x-scheme-handler/https;text/html;\n`,
    { mode: 0o600 },
  );
  await writeFile(
    path.join(applications, 'pinejay-claude-desktop.desktop'),
    `[Desktop Entry]\nType=Application\nName=Claude\nExec="${binary}" --ozone-platform=x11 --password-store=gnome-libsecret %u\nMimeType=x-scheme-handler/claude;\n`,
    { mode: 0o600 },
  );
  await writeFile(
    path.join(config, 'mimeapps.list'),
    '[Default Applications]\nx-scheme-handler/http=pinejay-desktop-browser.desktop;\nx-scheme-handler/https=pinejay-desktop-browser.desktop;\ntext/html=pinejay-desktop-browser.desktop;\nx-scheme-handler/claude=pinejay-claude-desktop.desktop;\n',
    { mode: 0o600 },
  );
  return {
    binary,
    env: {
      ...env,
      XDG_RUNTIME_DIR: runtime,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: data,
      XDG_DATA_DIRS: `${path.join(directory, 'share')}:/usr/local/share:/usr/share`,
      XDG_CURRENT_DESKTOP: 'GNOME',
      BROWSER: opener,
    },
  };
}

export async function waitForDesktopKeyring(env: NodeJS.ProcessEnv): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { stdout } = await exec(
      'gdbus',
      [
        'call',
        '--session',
        '--dest',
        'org.freedesktop.DBus',
        '--object-path',
        '/org/freedesktop/DBus',
        '--method',
        'org.freedesktop.DBus.NameHasOwner',
        'org.freedesktop.secrets',
      ],
      { env, timeout: 2000 },
    );
    if (stdout.trim() === '(true,)') return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('login_desktop_keyring_unavailable');
}
