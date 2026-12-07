export const DISABLED_EXTENSIONS_ENV = 'NANOCLAW_DISABLED_EXTENSIONS';

export function parseDisabledExtensionsEnv(raw: string | undefined): readonly string[] {
  return Object.freeze(
    (raw ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );
}

export function ownerEnabled(owner: string | null, disabled: readonly string[]): boolean {
  return owner === null || !disabled.includes(owner);
}
