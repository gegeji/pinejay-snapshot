import fs from 'node:fs';
import path from 'node:path';

export interface AutostartMarkerDependencies {
  readDir?: (directory: string) => fs.Dirent[];
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function readDirectory(
  directory: string,
  readDir: NonNullable<AutostartMarkerDependencies['readDir']>,
): fs.Dirent[] | null {
  try {
    return readDir(directory);
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error(`Cannot determine NanoClaw autostart policy because ${directory} is unreadable`, {
      cause: error,
    });
  }
}

function isNanoClawPlistMarker(name: string): boolean {
  return /^com\.(?:nanoclaw|pinejay)(?:\.[^.]+)*\.plist(?:\..+)?$/.test(name);
}

export function findAutostartDisabledMarker(
  homeDir: string,
  dependencies: AutostartMarkerDependencies = {},
): string | null {
  const readDir = dependencies.readDir ?? ((directory: string) => fs.readdirSync(directory, { withFileTypes: true }));
  const launchAgentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
  const entries = readDirectory(launchAgentsDir, readDir);
  if (entries === null) return null;

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('_disabled-')) continue;
    const disabledDir = path.join(launchAgentsDir, entry.name);
    const disabledEntries = readDirectory(disabledDir, readDir);
    if (disabledEntries === null) continue;
    const marker = disabledEntries.find((candidate) => candidate.isFile() && isNanoClawPlistMarker(candidate.name));
    if (marker) return path.join(disabledDir, marker.name);
  }
  return null;
}
