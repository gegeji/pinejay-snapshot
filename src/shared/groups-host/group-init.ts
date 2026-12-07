import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../config.js';
import { resolveGroupFolderPath } from './group-folder.js';
import { log } from '../log.js';
import {
  AGENT_INSTRUCTIONS_DIR,
  ensureInstructionsDir,
  instructionFilePath,
  LOCAL_INSTRUCTIONS_FILE,
} from './agent-instruction-files.js';
import type { AgentGroup } from '../types.js';

export function initGroupFilesystem(group: AgentGroup, opts?: { instructions?: string }): void {
  const initialized: string[] = [];

  const ensureDir = (dir: string, label: string): void => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      initialized.push(label);
    }
  };

  const groupDir = resolveGroupFolderPath(group.folder);
  ensureDir(groupDir, 'groupDir');

  const claudeLocalFile = instructionFilePath(groupDir, LOCAL_INSTRUCTIONS_FILE);
  if (!fs.existsSync(claudeLocalFile) && !fs.existsSync(path.join(groupDir, LOCAL_INSTRUCTIONS_FILE))) {
    ensureInstructionsDir(groupDir);
    fs.writeFileSync(claudeLocalFile, opts?.instructions ? opts.instructions + '\n' : '');
    initialized.push(`${AGENT_INSTRUCTIONS_DIR}/${LOCAL_INSTRUCTIONS_FILE}`);
  }

  const claudeDir = path.join(DATA_DIR, 'v2-sessions', group.id, '.claude-shared');
  ensureDir(claudeDir, '.claude-shared');

  if (initialized.length > 0) {
    log.info('Initialized group filesystem', {
      group: group.name,
      folder: group.folder,
      id: group.id,
      steps: initialized,
    });
  }
}
