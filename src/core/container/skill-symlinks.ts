import fs from 'fs';
import path from 'path';

import { DATA_DIR, UNAVAILABLE_CAPABILITIES } from '../../shared/config.js';
import { resolveGroupFolderPath } from '../../shared/groups-host/group-folder.js';
import { initGroupFilesystem } from '../../shared/groups-host/group-init.js';
import { log } from '../../shared/log.js';
import type { ProviderContainerContribution } from '../../shared/providers/provider-container-registry.js';
import type { AgentGroup } from '../../shared/types.js';
import type { ContainerConfig } from './container-config.js';
import { protocolFamilyForProvider } from './provider-family.js';
import { containerSkillEnabled } from '../../shared/extension-host/feature-owners.js';
import { installedDisabledExtensions } from '../../shared/extension-host/installed-extensions.js';

const PLUGIN_NAME = 'pinejay';

export function hostPluginDirectory(agentGroupId: string): string {
  return path.join(DATA_DIR, 'v2-sessions', agentGroupId, '.host-plugin');
}

function ensurePluginManifest(pluginDir: string): void {
  const manifestDir = path.join(pluginDir, '.claude-plugin');
  fs.mkdirSync(manifestDir, { recursive: true });
  const manifest = `${JSON.stringify({ name: PLUGIN_NAME, version: '1.0.0', description: 'Skills the Host provides to this group' }, null, 2)}\n`;
  const file = path.join(manifestDir, 'plugin.json');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== manifest) fs.writeFileSync(file, manifest);
}

export function syncSessionSkillSymlinks(
  agentGroup: AgentGroup,
  containerConfig: ContainerConfig,
  providerContribution: ProviderContainerContribution,
): void {
  const groupDir = resolveGroupFolderPath(agentGroup.folder);
  const hostGroupSkillsDir = path.join(groupDir, 'skills');

  initGroupFilesystem(agentGroup);

  if (protocolFamilyForProvider(containerConfig.provider) === 'anthropic') {
    const pluginDir = hostPluginDirectory(agentGroup.id);
    ensurePluginManifest(pluginDir);
    syncSkillSymlinks(pluginDir, containerConfig);
    syncGroupSkillSymlinks(pluginDir, hostGroupSkillsDir);
  }
  syncProviderSkillSymlinks(providerContribution, containerConfig, hostGroupSkillsDir);
}

function createSymlinkIfMissing(linkPath: string, target: string): void {
  try {
    fs.lstatSync(linkPath);
    return;
  } catch {}
  fs.symlinkSync(target, linkPath);
}

const warnedSharedSkillBlockers = new Set<string>();

function ensureSharedSkillSymlink(linkPath: string, target: string, skill: string): void {
  try {
    const existing = fs.lstatSync(linkPath);
    if (existing.isSymbolicLink()) {
      warnedSharedSkillBlockers.delete(linkPath);
      return;
    }

    if (!warnedSharedSkillBlockers.has(linkPath)) {
      log.warn('Shared skill symlink blocked by existing path', { skill, path: linkPath });
      warnedSharedSkillBlockers.add(linkPath);
    }
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  warnedSharedSkillBlockers.delete(linkPath);
  fs.symlinkSync(target, linkPath);
}

function syncSkillSymlinks(skillHomeDir: string, containerConfig: ContainerConfig): void {
  const skillsDir = path.join(skillHomeDir, 'skills');
  if (!fs.existsSync(skillsDir)) {
    fs.mkdirSync(skillsDir, { recursive: true });
  }

  const projectRoot = process.cwd();
  const sharedSkillsDir = path.join(projectRoot, 'container', 'skills');
  let desired: string[];
  if (containerConfig.skills === 'all') {
    desired = fs.existsSync(sharedSkillsDir)
      ? fs.readdirSync(sharedSkillsDir).filter((e) => {
          try {
            return fs.statSync(path.join(sharedSkillsDir, e)).isDirectory();
          } catch {
            return false;
          }
        })
      : [];
  } else {
    desired = containerConfig.skills;
  }

  if (!containerConfig.agentlyMailEnabled) {
    desired = desired.filter((s) => s !== 'agently-mail');
  }
  if (UNAVAILABLE_CAPABILITIES.has('browser')) {
    desired = desired.filter((s) => s !== 'agent-browser');
  }
  const disabled = installedDisabledExtensions();
  desired = desired.filter((skill) => containerSkillEnabled(skill, disabled));

  const desiredSet = new Set(desired);

  for (const entry of fs.readdirSync(skillsDir)) {
    const entryPath = path.join(skillsDir, entry);
    let isSymlink: boolean;
    try {
      isSymlink = fs.lstatSync(entryPath).isSymbolicLink();
    } catch {
      continue;
    }
    if (isSymlink && !desiredSet.has(entry)) {
      fs.unlinkSync(entryPath);
    }
  }

  for (const skill of desired) {
    ensureSharedSkillSymlink(path.join(skillsDir, skill), `/app/skills/${skill}`, skill);
  }
}

function syncProviderSkillSymlinks(
  providerContribution: ProviderContainerContribution,
  containerConfig: ContainerConfig,
  hostGroupSkillsDir: string,
): void {
  const codexMount = providerContribution.mounts?.find((mount) => mount.containerPath === '/home/node/.codex');
  if (!codexMount) return;

  syncSkillSymlinks(codexMount.hostPath, containerConfig);
  syncGroupSkillSymlinks(codexMount.hostPath, hostGroupSkillsDir);
}

export function syncGroupSkillSymlinks(claudeDir: string, hostGroupSkillsDir: string): void {
  const linkDir = path.join(claudeDir, 'skills');
  if (!fs.existsSync(linkDir)) {
    fs.mkdirSync(linkDir, { recursive: true });
  }

  let desired: string[] = [];
  try {
    if (fs.existsSync(hostGroupSkillsDir)) {
      desired = fs.readdirSync(hostGroupSkillsDir).filter((e) => {
        try {
          return fs.statSync(path.join(hostGroupSkillsDir, e)).isDirectory();
        } catch {
          return false;
        }
      });
    }
  } catch (err) {
    console.error(`[container-runner] syncGroupSkillSymlinks: failed to read ${hostGroupSkillsDir}: ${String(err)}`);
    return;
  }
  const desiredSet = new Set(desired);

  for (const entry of fs.readdirSync(linkDir)) {
    const entryPath = path.join(linkDir, entry);
    let isSymlink: boolean;
    let target = '';
    try {
      isSymlink = fs.lstatSync(entryPath).isSymbolicLink();
      if (isSymlink) target = fs.readlinkSync(entryPath);
    } catch {
      continue;
    }
    if (!isSymlink) continue;
    const isGroupLink = target.startsWith('/workspace/agent/skills/');
    if (isGroupLink && !desiredSet.has(entry)) {
      try {
        fs.unlinkSync(entryPath);
      } catch {}
    }
  }

  for (const slug of desired) {
    createSymlinkIfMissing(path.join(linkDir, slug), `/workspace/agent/skills/${slug}`);
  }
}
