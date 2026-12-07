function serialize(value: unknown, dropUndefinedKeys: boolean): string {
  if (Array.isArray(value)) return `[${value.map((item) => serialize(item, dropUndefinedKeys)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const kept = dropUndefinedKeys ? entries.filter(([, child]) => child !== undefined) : entries;
    return `{${kept
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${serialize(child, dropUndefinedKeys)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function canonicalJson(value: unknown): string {
  return serialize(value, false);
}

export function canonicalJsonIgnoringUndefined(value: unknown): string {
  return serialize(value, true);
}
