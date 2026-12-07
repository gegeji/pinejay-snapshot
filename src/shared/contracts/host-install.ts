import type { KnowledgeBaseMountScope } from '../config.js';
import type { StorageRootName, StorageRoots } from '../storage/roots.js';

export type { KnowledgeBaseMountScope };

interface BuildLanding {
  commit: string;
  match: 'tree' | 'patch';
  reviewedTree: string;
  integratedTree: string;
}

export interface HostInstall {
  readonly dataDir: string;
  readonly groupsDir: string;
  readonly timezone: string;
  storageRoots(): StorageRoots;
  storagePath(root: StorageRootName, relativePath: string): string;
  credentialPath(fileName: string): string;
  curationRulesPath(): string;
  rehearsal(): boolean;
  readonly runtimeBoard: {
    readonly bindHost: string;
    readonly port: number;
    readonly publicOrigin: string;
  };
  runningBuildContains(revision: string): boolean;
  runningBuildLanding(revision: string): BuildLanding | null;
  runningBuildMatches(revisions: readonly string[]): Promise<ReadonlyMap<string, true | BuildLanding | null>>;
  runningBuildContainsAsync(revision: string): Promise<boolean>;
  runningBuildKey(): Promise<string | null>;
  knowledgeBasePath(): string;
  knowledgeBaseMountScope(): KnowledgeBaseMountScope;
}

export interface ExtensionSlot<T> {
  set(value: T): void;
  get(): T;
}

export function extensionSlot<T>(name: string): ExtensionSlot<T> {
  let value: { readonly current: T } | null = null;
  return Object.freeze({
    set(next: T): void {
      value = { current: next };
    },
    get(): T {
      if (!value) throw new Error(`${name} was read before its extension was set up`);
      return value.current;
    },
  });
}
