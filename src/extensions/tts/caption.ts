import type { TtsTier } from './cache.js';
import { voiceReplyCopy } from './copy.js';

const CAPTION_EXCERPT_CHARS = 25;

export function voiceCaption(tier: TtsTier, text: string): string {
  const chars = [...text];
  const excerpt =
    chars.length > CAPTION_EXCERPT_CHARS ? `${chars.slice(0, CAPTION_EXCERPT_CHARS).join('').trimEnd()}…` : text;
  return tier === 'expressive'
    ? `*${voiceReplyCopy('voiceReply.caption.expressive')}*「${excerpt}」`
    : `「${excerpt}」`;
}
