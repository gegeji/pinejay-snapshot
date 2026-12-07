import type { HostExtensionRegistrations } from '../../shared/contracts/host-extension.js';
import type { Access, CliCommand, CliResource } from '../../shared/contracts/cli-resource.js';
import { expandCliResource } from './crud.js';
import { helpCommands } from './help.js';

export type { Access };
export type CommandDef<TArgs = unknown, TData = unknown> = CliCommand<TArgs, TData>;

const registry = new Map<string, CommandDef>();
const resources = new Map<string, CliResource>();

export function register<TArgs, TData>(def: CommandDef<TArgs, TData>): void {
  if (registry.has(def.name)) {
    throw new Error(`CLI command "${def.name}" already registered`);
  }
  registry.set(def.name, def as CommandDef);
}

export interface CliRegistryContents {
  readonly resources?: readonly CliResource[];
  readonly commands?: readonly CommandDef[];
}

export function installCliRegistry(contents: CliRegistryContents = {}): void {
  registry.clear();
  resources.clear();
  for (const def of contents.resources ?? []) {
    if (resources.has(def.plural)) throw new Error(`CLI resource "${def.plural}" already registered`);
    resources.set(def.plural, def);
    for (const command of expandCliResource(def)) register(command);
  }
  for (const command of contents.commands ?? []) register(command);
  for (const command of helpCommands({ resources: getResources, commands: listCommands })) register(command);
}

export function installCliRegistrations(
  registrations: Pick<HostExtensionRegistrations, 'cliResources' | 'cliCommands'>,
  core: { readonly resources?: readonly CliResource[] } = {},
): void {
  installCliRegistry({
    resources: [...registrations.cliResources.map((entry) => entry.resource), ...(core.resources ?? [])],
    commands: registrations.cliCommands.map((entry) => entry.command),
  });
}

export function lookup(name: string): CommandDef | undefined {
  return registry.get(name);
}

export function listCommands(): CommandDef[] {
  return [...registry.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function getResources(): CliResource[] {
  return [...resources.values()].sort((a, b) => a.plural.localeCompare(b.plural));
}

export function getResource(plural: string): CliResource | undefined {
  return resources.get(plural);
}
