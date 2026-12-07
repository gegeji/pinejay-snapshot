import { execFileSync } from 'child_process';
import fs from 'fs';

import { recordRuntimeEvent } from '../db/runtime-events.js';
import { findAutostartDisabledMarker as findLifecycleAutostartDisabledMarker } from '../host-lifecycle/autostart-marker.js';
import { log } from '../log.js';
import { LAUNCHD_PLIST } from './types.js';

export interface LaunchdPlist {
  workingDirectory: string | null;
  programArguments: string[];
}

export function parsePlistBuddyPrint(text: string): LaunchdPlist {
  const workingDirectoryMatch = text.match(/^\s*WorkingDirectory = (.+)$/m);
  const programArguments: string[] = [];
  const lines = text.split('\n');
  let inProgramArguments = false;

  for (const line of lines) {
    if (/^\s*ProgramArguments = Array \{/.test(line)) {
      inProgramArguments = true;
      continue;
    }
    if (inProgramArguments && /^\s*\}/.test(line)) {
      inProgramArguments = false;
      continue;
    }
    if (inProgramArguments) {
      const value = line.trim();
      if (value) programArguments.push(value);
    }
  }

  return {
    workingDirectory: workingDirectoryMatch ? workingDirectoryMatch[1] : null,
    programArguments,
  };
}

export function readLaunchdPlist(plistPath = LAUNCHD_PLIST): LaunchdPlist {
  if (!fs.existsSync(plistPath)) throw new Error(`launchd plist does not exist: ${plistPath}`);
  const text = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print', plistPath], {
    encoding: 'utf8',
  });
  return parsePlistBuddyPrint(text);
}

export function findAutostartDisabledMarker(homeDir = process.env.HOME ?? ''): string | null {
  try {
    return findLifecycleAutostartDisabledMarker(homeDir);
  } catch (err) {
    log.error('CRITICAL: autostart marker check is inconclusive', {
      homeDir,
      err,
    });
    safeEmitMarkerUnreadable(err, 'marker-scan');
    throw new Error('Cannot establish whether NanoClaw launchd autostart is disabled', { cause: err });
  }
}

function safeEmitMarkerUnreadable(err: unknown, where: string): void {
  try {
    recordRuntimeEvent({
      severity: 'critical',
      summary: `Autostart-disabled marker check failed (${where})`,
      detail: {
        kind: 'observability.event-write-failed',
        originalKind: 'autostart-marker-unreadable',
        error: err instanceof Error ? err.message : String(err),
      },
    });
  } catch {}
}
