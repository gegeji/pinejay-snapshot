import { execSync } from 'child_process';
import fs from 'fs';
import os from 'os';

import { detectLinuxInitSystem } from '../src/shared/host-lifecycle/supervisor-discovery.js';

export type Platform = 'macos' | 'linux' | 'unknown';
export type ServiceManager = 'launchd' | 'systemd' | 'none';

export function getPlatform(): Platform {
  const platform = os.platform();
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') return 'linux';
  return 'unknown';
}

export function isWSL(): boolean {
  if (os.platform() !== 'linux') return false;
  try {
    const release = fs.readFileSync('/proc/version', 'utf-8').toLowerCase();
    return release.includes('microsoft') || release.includes('wsl');
  } catch {
    return false;
  }
}

export function isRoot(): boolean {
  return process.getuid?.() === 0;
}

export function isHeadless(): boolean {
  if (getPlatform() === 'linux') {
    return !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  }
  return false;
}

export function hasSystemd(dependencies: { platform?: Platform; readInitComm?: () => string } = {}): boolean {
  if ((dependencies.platform ?? getPlatform()) !== 'linux') return false;
  return detectLinuxInitSystem(dependencies.readInitComm) === 'systemd';
}

export function getServiceManager(
  dependencies: { platform?: Platform; readInitComm?: () => string } = {},
): ServiceManager {
  const platform = dependencies.platform ?? getPlatform();
  if (platform === 'macos') return 'launchd';
  if (platform === 'linux') {
    if (hasSystemd({ platform, ...(dependencies.readInitComm ? { readInitComm: dependencies.readInitComm } : {}) })) {
      return 'systemd';
    }
    return 'none';
  }
  return 'none';
}

export function getNodePath(): string {
  try {
    return execSync('command -v node', { encoding: 'utf-8' }).trim();
  } catch {
    return process.execPath;
  }
}

export function commandExists(name: string): boolean {
  try {
    execSync(`command -v ${name}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function getNodeVersion(): string | null {
  try {
    const version = execSync('node --version', { encoding: 'utf-8' }).trim();
    return version.replace(/^v/, '');
  } catch {
    return null;
  }
}

export function getNodeMajorVersion(): number | null {
  const version = getNodeVersion();
  if (!version) return null;
  const major = parseInt(version.split('.')[0], 10);
  return isNaN(major) ? null : major;
}
