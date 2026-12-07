import { describe, expect, it } from 'bun:test';

import { categorizeMessage, formatSingleChat } from './formatter.js';
import type { MessageInRow } from './db/messages-in.js';
import { restoreSkillSlashCommands } from './skill-slash.js';

function chat(text: string, kind = 'chat-sdk'): MessageInRow {
  return {
    id: 'in-1',
    seq: 2,
    kind,
    timestamp: '2026-01-01T00:00:00.000Z',
    content: JSON.stringify({ text, sender: 'Someone' }),
  } as MessageInRow;
}

const installed =
  (...names: string[]) =>
  (name: string) =>
    names.includes(name);

function textOf(message: MessageInRow): string {
  return (JSON.parse(message.content) as { text: string }).text;
}

describe('restoreSkillSlashCommands', () => {
  const exists = installed('read-epub', 'word');

  it('maps the Telegram-safe spelling back to the hyphenated skill', () => {
    const [restored] = restoreSkillSlashCommands([chat('/read_epub 拆解 this.epub')], exists);
    expect(textOf(restored)).toBe('/read-epub 拆解 this.epub');
  });

  it('drops a bot suffix and keeps the arguments untouched', () => {
    const [restored] = restoreSkillSlashCommands([chat('/read_epub@example_bot a_b  c')], exists);
    expect(textOf(restored)).toBe('/read-epub a_b  c');
  });

  it('reaches Claude as a native command and Codex as the same text', () => {
    const [restored] = restoreSkillSlashCommands([chat('/read_epub x')], exists);
    expect(categorizeMessage(restored)).toMatchObject({ category: 'passthrough', text: '/read-epub x' });
    expect(formatSingleChat(restored, () => undefined)).toContain('/read-epub x');
  });

  it('leaves the hyphenated form, typed splits and unknown names alone', () => {
    const rows = [chat('/read-epub x'), chat('/read -epub x'), chat('/no_such_skill x'), chat('read_epub x')];
    expect(restoreSkillSlashCommands(rows, exists)).toEqual(rows);
  });

  it('keeps a name that is itself an installed skill', () => {
    const rows = [chat('/read_epub x')];
    expect(restoreSkillSlashCommands(rows, installed('read_epub', 'read-epub'))).toEqual(rows);
  });

  it('only touches chat rows', () => {
    const rows = [chat('/read_epub x', 'task')];
    expect(restoreSkillSlashCommands(rows, exists)).toEqual(rows);
  });
});
