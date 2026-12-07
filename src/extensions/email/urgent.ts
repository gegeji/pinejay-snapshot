import type { EmailImportance } from './queries.js';

export interface UrgencyConfig {
  urgent_senders: string[];
  urgent_keywords: string[];
  provider_importance_is_urgent?: boolean;
}

export interface UrgencyEmail {
  from_email: string;
  subject: string;
  importance?: EmailImportance | null;
  starred?: boolean | null;
}

export function detectUrgency(email: UrgencyEmail, config: UrgencyConfig): boolean {
  return explainUrgency(email, config).length > 0;
}

export function explainUrgency(email: UrgencyEmail, config: UrgencyConfig): string[] {
  const reasons: string[] = [];
  const from = email.from_email.toLowerCase();
  const sender = config.urgent_senders.find((candidate) => from.includes(candidate.toLowerCase()));
  if (sender) reasons.push(`发件人规则 ${sender}`);

  const subject = email.subject.toLowerCase();
  const keyword = config.urgent_keywords.find((candidate) => subject.includes(candidate.toLowerCase()));
  if (keyword) reasons.push(`主题关键词 ${keyword}`);

  if (config.provider_importance_is_urgent === true && email.importance === 'high') {
    reasons.push('提供方重要标记');
  }
  if (email.starred === true) reasons.push('已加星');
  return reasons;
}
