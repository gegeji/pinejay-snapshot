export function generateRuleId(): string {
  return `fb-${Math.random().toString(36).slice(2, 8)}`;
}
