let disabled: readonly string[] = Object.freeze([]);

export function installDisabledExtensions(ids: readonly string[]): void {
  disabled = Object.freeze([...ids]);
}

export function installedDisabledExtensions(): readonly string[] {
  return disabled;
}
