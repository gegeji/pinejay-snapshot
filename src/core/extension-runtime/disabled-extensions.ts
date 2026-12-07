import fs from 'node:fs';

import type { HostExtension } from '../../shared/contracts/host-extension.js';
import type { HostInstall } from '../../shared/contracts/host-install.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';

export const EXTENSIONS_CONFIG_FILE = 'extensions.json';

export const RETIRED_EXTENSION_IDS: readonly string[] = ['skill-curator'];

export function extensionsConfigPath(install: Pick<HostInstall, 'storagePath'> = hostInstall): string {
  return install.storagePath('config', EXTENSIONS_CONFIG_FILE);
}

export function parseExtensionsConfig(text: string, source: string): readonly string[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid extension settings in ${source}: not JSON (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid extension settings in ${source}: expected an object like {"disabled": ["wiki"]}`);
  }
  const unknownKeys = Object.keys(value).filter((key) => key !== 'disabled');
  if (unknownKeys.length > 0) {
    throw new Error(`Invalid extension settings in ${source}: unknown key ${unknownKeys.join(', ')}`);
  }
  const disabled = 'disabled' in value ? (value as { disabled: unknown }).disabled : [];
  if (!Array.isArray(disabled) || disabled.some((id) => typeof id !== 'string' || id.trim() === '')) {
    throw new Error(`Invalid extension settings in ${source}: "disabled" must be a list of extension ids`);
  }
  return Object.freeze(disabled.map((id: string) => id.trim()));
}

export function readDisabledExtensions(file: string = extensionsConfigPath()): readonly string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([]);
    throw error;
  }
  return parseExtensionsConfig(text, file);
}

export function checkDisabledExtensions(
  extensions: readonly HostExtension[],
  disabled: readonly string[],
): readonly string[] {
  const known = new Map(extensions.map((extension) => [extension.id, extension]));
  const problems: string[] = [];
  for (const extension of extensions) {
    for (const dependency of extension.dependsOn ?? []) {
      if (!known.has(dependency)) problems.push(`${extension.id} depends on unknown extension ${dependency}`);
    }
  }
  const listed = new Set<string>();
  for (const id of disabled) {
    if (listed.has(id)) problems.push(`${id} is listed twice`);
    listed.add(id);
    if (!known.has(id) && !RETIRED_EXTENSION_IDS.includes(id)) problems.push(`unknown extension ${id}`);
  }
  for (const extension of extensions) {
    if (listed.has(extension.id)) continue;
    for (const dependency of extension.dependsOn ?? []) {
      if (listed.has(dependency)) {
        problems.push(
          `${extension.id} depends on ${dependency}; disable ${extension.id} as well or keep ${dependency} enabled`,
        );
      }
    }
  }
  if (problems.length > 0) {
    const ids = extensions.map((extension) => extension.id).join(', ');
    throw new Error(`Cannot disable Host extensions: ${problems.join('; ')} (extensions: ${ids})`);
  }
  return Object.freeze(extensions.filter((extension) => listed.has(extension.id)).map((extension) => extension.id));
}

export function disabledMonitoringExtensions(
  extensions: readonly HostExtension[],
  disabled: readonly string[],
): readonly string[] {
  return extensions.filter((extension) => extension.monitoring && disabled.includes(extension.id)).map((e) => e.id);
}

export function disabledExtensionWarnings(
  extensions: readonly HostExtension[],
  disabled: readonly string[],
): readonly { readonly id: string; readonly warning: string }[] {
  return extensions.flatMap((extension) =>
    extension.disabledWarning && disabled.includes(extension.id)
      ? [{ id: extension.id, warning: extension.disabledWarning }]
      : [],
  );
}

export function componentExtensionId(componentId: string): string {
  return componentId.startsWith('module:') ? componentId.slice('module:'.length) : componentId;
}
