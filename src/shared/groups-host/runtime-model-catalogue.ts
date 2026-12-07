interface RuntimeCatalogueEntry {
  readonly defaultModel: string;
  readonly models: readonly string[];
}

const CATALOGUE: Readonly<Record<string, RuntimeCatalogueEntry>> = Object.freeze({
  codex: {
    defaultModel: 'gpt-6.1-sol',
    models: ['gpt-6.1-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra'],
  },
  claude: {
    defaultModel: 'claude-opus-5-5',
    models: ['claude-opus-5-5', 'claude-sonnet-4-6'],
  },
});

export function catalogueRuntimes(): string[] {
  return Object.keys(CATALOGUE);
}

export function catalogueModels(runtime: string): readonly string[] {
  return CATALOGUE[runtime]?.models ?? [];
}

export function catalogueDefaultModel(runtime: string, installDefault: string | null): string | null {
  const entry = CATALOGUE[runtime];
  if (!entry) return null;
  const preferred = installDefault?.trim().toLowerCase();
  return entry.models.find((model) => model.toLowerCase() === preferred) ?? entry.defaultModel;
}

export function catalogueRuntimeOfModel(model: string): string | null {
  const wanted = model.trim().toLowerCase();
  for (const [runtime, entry] of Object.entries(CATALOGUE)) {
    if (entry.models.some((candidate) => candidate.toLowerCase() === wanted)) return runtime;
  }
  return null;
}
