import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { canonicalJson } from '../util/canonical-json.js';

import { planGroupClaudeMd } from './claude-md-compose.js';
import type { ContainerConfig } from './group-config-contract.js';

export const SESSION_INPUT_VALIDATOR_VERSION = 1;

export const SESSION_INPUT_FILES = {
  containerJson: 'container.json',
  instructions: 'CLAUDE.md',
  fragments: 'claude-fragments.json',
  mountInput: 'mount-input.json',
} as const;

export interface SessionInputMaterialization {
  directory: string;
  files: Record<string, string>;
}

export class SessionInputValidationError extends Error {
  constructor(
    message: string,
    readonly file: string,
  ) {
    super(message);
    this.name = 'SessionInputValidationError';
  }
}

function sha256(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function writeAndHash(directory: string, basename: string, contents: string, files: Record<string, string>): void {
  const target = path.join(directory, basename);
  fs.writeFileSync(target, contents);
  files[basename] = sha256(contents);
}

export function materializeSessionInputs(input: {
  group: { id: string; folder: string };
  config: ContainerConfig;
  directory: string;
}): SessionInputMaterialization {
  const { group, config, directory } = input;
  if (!fs.existsSync(directory)) {
    throw new SessionInputValidationError(`validation directory does not exist: ${directory}`, directory);
  }

  const files: Record<string, string> = {};

  writeAndHash(directory, SESSION_INPUT_FILES.containerJson, JSON.stringify(config, null, 2) + '\n', files);

  const plan = planGroupClaudeMd(group, {
    sourceDir: path.resolve(process.cwd(), 'groups', group.folder),
    mcpServers: config.mcpServers ?? {},
    urlPrefetch: config.urlPrefetch === true,
    mcpTools: config.mcpTools,
  });

  writeAndHash(directory, SESSION_INPUT_FILES.instructions, plan.body, files);

  const fragments = [...plan.fragments.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, fragment]) => ({ name, type: fragment.type, content: fragment.content }));
  writeAndHash(directory, SESSION_INPUT_FILES.fragments, canonicalJson(fragments) + '\n', files);

  writeAndHash(
    directory,
    SESSION_INPUT_FILES.mountInput,
    canonicalJson({ additionalMounts: config.additionalMounts ?? [] }) + '\n',
    files,
  );

  return { directory, files };
}

export function validateSessionInputs(materialization: SessionInputMaterialization): { sha256: string } {
  const { directory, files } = materialization;
  const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    throw new SessionInputValidationError('no generated session inputs to validate', directory);
  }

  const observed: Record<string, string> = {};
  for (const [basename, expected] of entries) {
    const target = path.join(directory, basename);
    if (!fs.existsSync(target)) {
      throw new SessionInputValidationError(`generated session input is missing: ${basename}`, basename);
    }
    const actual = sha256(fs.readFileSync(target));
    if (actual !== expected) {
      throw new SessionInputValidationError(
        `generated session input changed after write: ${basename} (${expected} -> ${actual})`,
        basename,
      );
    }
    observed[basename] = actual;
  }

  return { sha256: sha256(canonicalJson(observed)) };
}
