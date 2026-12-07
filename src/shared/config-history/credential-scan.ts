export interface CredentialFinding {
  line: number;
  kind: string;
}

interface Rule {
  kind: string;
  pattern: RegExp;
}

const RULES: readonly Rule[] = Object.freeze([
  { kind: 'PEM private key block', pattern: /-----BEGIN[A-Z ]*PRIVATE KEY-----/ },
  { kind: 'OpenAI-style API key', pattern: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { kind: 'Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/ },
  { kind: 'GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { kind: 'Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { kind: 'Google API key', pattern: /\bAIza[A-Za-z0-9_-]{30,}/ },
  { kind: 'AWS access key id', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { kind: 'Telegram bot token', pattern: /\b\d{8,10}:[A-Za-z0-9_-]{30,45}\b/ },
  { kind: 'nmem API key', pattern: /\bnmem_[A-Za-z0-9_-]{20,}/ },
  { kind: 'JSON Web Token', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  {
    kind: 'assigned secret literal',
    pattern:
      /\b(?:pass(?:word|wd)|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|bearer)\b\s*[:=]\s*["']?[A-Za-z0-9_\-./+]{12,}["']?/i,
  },
]);

const VAULT_REFERENCE = /\$\{?[A-Z][A-Z0-9_]*\}?|<vault:[^>]+>|\bkeychain:[A-Za-z0-9_.-]+/;

export function scanForCredentials(content: string): CredentialFinding[] {
  const findings: CredentialFinding[] = [];
  const lines = content.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const referenceOnly = VAULT_REFERENCE.test(line);
    for (const rule of RULES) {
      if (referenceOnly && rule.kind === 'assigned secret literal') continue;
      if (rule.pattern.test(line)) findings.push({ line: index + 1, kind: rule.kind });
    }
  }
  return findings;
}

export function describeFindings(findings: readonly CredentialFinding[]): string {
  return findings.map((f) => `line ${f.line}: ${f.kind}`).join('; ');
}
