/**
 * Telegram commands cannot contain a hyphen, so a skill named `read-epub` is
 * typed as `/read_epub`. The skills keep their hyphenated names (directories,
 * frontmatter and paths depend on them); this maps the leading token back
 * before the batch is formatted, so both runtimes see the name they know.
 *
 * Claude dispatches a leading `/name` natively. Codex has no slash dispatch:
 * its model reads the same text and picks the skill from its description, as
 * it does for the hyphenated form.
 */
import fs from 'fs';
import path from 'path';

import type { MessageInRow } from './db/messages-in.js';
import { resolveSkillSearchPaths } from './skill-loader.js';

const SLASH_TOKEN = /^\/([a-z0-9]+(?:_[a-z0-9]+)+)(?:@[a-z0-9_]+)?(?=\s|$)/i;

export function skillInstalledIn(roots: readonly string[]): (name: string) => boolean {
  return (name) => roots.some((root) => fs.existsSync(path.join(root, name, 'SKILL.md')));
}

export function skillRoots(groupDir: string): string[] {
  const home = process.env.HOME || '/home/node';
  return [...resolveSkillSearchPaths(groupDir), path.join(home, '.codex', 'skills')];
}

export function restoreSkillSlashCommands(
  messages: MessageInRow[],
  skillExists: (name: string) => boolean,
): MessageInRow[] {
  return messages.map((message) => {
    if (message.kind !== 'chat' && message.kind !== 'chat-sdk') return message;
    let content: Record<string, unknown>;
    try {
      content = JSON.parse(message.content);
    } catch {
      return message;
    }
    const text = typeof content?.text === 'string' ? content.text : null;
    if (text === null) return message;
    const lead = text.length - text.trimStart().length;
    const match = SLASH_TOKEN.exec(text.slice(lead));
    if (!match) return message;
    const typed = match[1].toLowerCase();
    const skill = typed.replace(/_/g, '-');
    if (skillExists(typed) || !skillExists(skill)) return message;
    const restored = `${text.slice(0, lead)}/${skill}${text.slice(lead + match[0].length)}`;
    return { ...message, content: JSON.stringify({ ...content, text: restored }) };
  });
}
