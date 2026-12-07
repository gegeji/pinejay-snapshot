export const CAPABILITY_NAMES = ['browser', 'x_scrape', 'retrospective'] as const;
export type CapabilityName = (typeof CAPABILITY_NAMES)[number];

export const RETIRED_CAPABILITY_NAMES: readonly string[] = ['local_tts', 'local_whisper'];

const HUMAN_NAMES: Record<CapabilityName, string> = {
  browser: 'Browser invocation',
  x_scrape: 'X (Twitter) scraping',
  retrospective: '会话复盘与技能整理',
};

export function capabilityUnavailableMessage(capability: CapabilityName): string {
  if (capability === 'retrospective') return '复盘功能已停用。';
  return `${HUMAN_NAMES[capability]} is not provided by this deployment (NANOCLAW_UNAVAILABLE_CAPABILITIES includes ${capability})`;
}
