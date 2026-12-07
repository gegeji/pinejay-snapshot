export function providerName(source: string | null | undefined): string {
  if (!source) return 'Claude Code';
  if (source.startsWith('claude')) return 'Claude Code';
  if (source.startsWith('rollout') || source.endsWith('.jsonl')) return 'Codex';
  return source;
}
