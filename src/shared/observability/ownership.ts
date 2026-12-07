import path from 'node:path';

export type ComponentLayer = 'core' | 'feature' | 'shared' | 'entrypoint';

const COMPONENT_LAYERS: readonly ComponentLayer[] = ['core', 'feature', 'shared', 'entrypoint'];

export interface OwnershipComponent {
  id: string;
  layer: ComponentLayer | null;
  files: string[];
  directories: string[];
  mayImport: string[];
  designSensitive: string[];
  spec: string;
}

export interface SharedInterface {
  id: string;
  file: string;
  symbols: string[];
  owner: string;
  allowedConsumers: string[];
  spec: string;
}

export interface OwnershipConfig {
  version: 1;
  components: OwnershipComponent[];
  sharedInterfaces: SharedInterface[];
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b, 'en'));
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${label} must be an array of strings`);
  }
  return uniqueSorted(value);
}

function requireRelativePath(value: string, label: string, directory = false): void {
  if (!value || path.isAbsolute(value) || value.includes('\\') || value.split('/').includes('..')) {
    throw new Error(`${label} must be a normalized repository-relative path: ${value}`);
  }
  if (directory !== value.endsWith('/')) {
    throw new Error(`${label} ${directory ? 'must' : 'must not'} end with /: ${value}`);
  }
}

function requireDesignSpec(value: string, label: string): void {
  requireRelativePath(value, label);
  if (!/^docs\/design\/.+\.md$/.test(value)) {
    throw new Error(`${label} must point to a Markdown specification under docs/design/: ${value}`);
  }
}

export function parseOwnership(raw: string): OwnershipConfig {
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (value.version !== 1) throw new Error('architecture ownership version must be 1');
  if (!Array.isArray(value.components) || !Array.isArray(value.sharedInterfaces)) {
    throw new Error('architecture ownership requires components and sharedInterfaces arrays');
  }
  const components = value.components.map((item, index): OwnershipComponent => {
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || typeof row.spec !== 'string') {
      throw new Error(`components[${index}] requires string id and spec`);
    }
    if (row.layer !== undefined && !COMPONENT_LAYERS.includes(row.layer as ComponentLayer)) {
      throw new Error(`components[${index}].layer must be one of ${COMPONENT_LAYERS.join(', ')}`);
    }
    const component = {
      id: row.id,
      layer: (row.layer as ComponentLayer | undefined) ?? null,
      files: requireStringArray(row.files, `components[${index}].files`),
      directories: requireStringArray(row.directories, `components[${index}].directories`),
      mayImport: requireStringArray(row.mayImport, `components[${index}].mayImport`),
      designSensitive: requireStringArray(row.designSensitive, `components[${index}].designSensitive`),
      spec: row.spec,
    };
    component.files.forEach((file) => requireRelativePath(file, `${component.id}.files`));
    component.directories.forEach((directory) => requireRelativePath(directory, `${component.id}.directories`, true));
    component.designSensitive.forEach((file) =>
      requireRelativePath(file, `${component.id}.designSensitive`, file.endsWith('/')),
    );
    requireDesignSpec(component.spec, `${component.id}.spec`);
    return component;
  });
  const sharedInterfaces = value.sharedInterfaces.map((item, index): SharedInterface => {
    const row = item as Record<string, unknown>;
    for (const field of ['id', 'file', 'owner', 'spec']) {
      if (typeof row[field] !== 'string') throw new Error(`sharedInterfaces[${index}].${field} must be a string`);
    }
    const entry = {
      id: row.id as string,
      file: row.file as string,
      symbols: requireStringArray(row.symbols, `sharedInterfaces[${index}].symbols`),
      owner: row.owner as string,
      allowedConsumers: requireStringArray(row.allowedConsumers, `sharedInterfaces[${index}].allowedConsumers`),
      spec: row.spec as string,
    };
    requireRelativePath(entry.file, `${entry.id}.file`);
    requireDesignSpec(entry.spec, `${entry.id}.spec`);
    return entry;
  });
  return { version: 1, components, sharedInterfaces };
}

export function matchingComponents(file: string, ownership: OwnershipConfig): OwnershipComponent[] {
  return ownership.components.filter(
    (component) =>
      component.files.includes(file) || component.directories.some((directory) => file.startsWith(directory)),
  );
}
