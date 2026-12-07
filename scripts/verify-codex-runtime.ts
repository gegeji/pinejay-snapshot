#!/usr/bin/env tsx
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { CONTAINER_IMAGE, DATA_DIR } from '../src/shared/config.js';
import { getAgentGroupImageTag } from '../src/shared/db/agent-group-images.js';
import { getAllAgentGroups } from '../src/shared/db/agent-groups.js';
import { initDb } from '../src/shared/db/connection.js';
import { getGroupConfig } from '../src/shared/groups-host/group-config.js';

type Finding = {
  group: string;
  reason: string;
};

const root = process.cwd();
const runtimeBin = process.env.CONTAINER_RUNTIME || (process.platform === 'darwin' ? 'container' : 'docker');

const findings: Finding[] = [];
const imageToGroups = new Map<string, string[]>();
const unconfiguredGroups: string[] = [];
let authModeChecked = 0;

function noteImage(image: string, group: string): void {
  const groups = imageToGroups.get(image) ?? [];
  groups.push(group);
  imageToGroups.set(image, groups);
}

initDb(path.join(DATA_DIR, 'v2.db'), { readonly: true });
for (const agentGroup of getAllAgentGroups()) {
  if (agentGroup.archived_at) continue;
  const group = agentGroup.folder;
  const config = getGroupConfig(agentGroup.id);
  const routes = config?.runtimeRoutes;
  const channel = routes ? routes.routes[routes.defaultRoute]?.channel : undefined;
  if (!channel) {
    unconfiguredGroups.push(group);
    continue;
  }
  if (channel !== 'codex-oauth') {
    findings.push({ group, reason: `default route channel is ${JSON.stringify(channel)}, expected "codex-oauth"` });
    continue;
  }
  authModeChecked++;
  noteImage(getAgentGroupImageTag(agentGroup.id) || CONTAINER_IMAGE, group);
}

for (const [image, groups] of imageToGroups) {
  const codexHome = fs.mkdtempSync(path.join(root, '.tmp-codex-verify-'));
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'service_tier = "default"\n');
  try {
    execFileSync(
      runtimeBin,
      [
        'run',
        '--rm',
        '--entrypoint',
        'bash',
        '--mount',
        `type=bind,source=${codexHome},target=/home/node/.codex`,
        image,
        '-c',
        'command -v codex >/dev/null && codex --version >/dev/null && timeout 10 codex app-server --listen stdio:// </dev/null',
      ],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
      },
    );
    console.log(`ok image ${image}: codex app-server config parse succeeded (${groups.length} group(s))`);
  } catch (err) {
    const message =
      err && typeof err === 'object' && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr || '').trim()
        : err instanceof Error
          ? err.message
          : String(err);
    for (const group of groups) {
      findings.push({ group, reason: `image ${image} cannot run codex: ${message || 'unknown error'}` });
    }
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
}

if (findings.length > 0) {
  console.error('Codex runtime verification failed:');
  for (const finding of findings) {
    console.error(`- ${finding.group}: ${finding.reason}`);
  }
  process.exit(1);
}

console.log(`ok ${imageToGroups.size} image(s); default route checked for ${authModeChecked} group(s)`);
if (unconfiguredGroups.length > 0) {
  console.log(
    `note: ${unconfiguredGroups.length} group(s) NOT verified (no runtime route configured): ${unconfiguredGroups.join(', ')}`,
  );
}
