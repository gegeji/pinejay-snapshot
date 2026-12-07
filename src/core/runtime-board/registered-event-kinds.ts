import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';

export interface RegisteredEventKind {
  readonly extensionId: string;
  readonly kind: ExtensionEventKind;
}

let registered: ReadonlyMap<string, RegisteredEventKind> = new Map();

export function setRegisteredEventKinds(entries: readonly RegisteredEventKind[]): void {
  registered = new Map(entries.map((entry) => [entry.kind.kind, entry]));
}

export function registeredEventKind(kind: string): RegisteredEventKind | undefined {
  return registered.get(kind);
}

export function registeredEventKinds(): Iterable<RegisteredEventKind> {
  return registered.values();
}
