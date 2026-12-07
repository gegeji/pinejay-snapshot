import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { initTestSessionDb, closeSessionDb, getInboundDb } from '../../core/db/connection.js';
import { getUndeliveredMessages } from '../../core/db/messages-out.js';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { sendVoice, sendVoiceMessage, type VoiceSourceDirs } from './voice.js';

beforeEach(() => {
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('peer', 'Peer', 'agent', NULL, NULL, 'ag-peer')`,
    )
    .run();
});

afterEach(() => {
  closeSessionDb();
});

function tempVoiceDirs(): VoiceSourceDirs {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'voice-source-')));
  fs.mkdirSync(path.join(root, 'agent'));
  return { root, workspace: path.join(root, 'agent') };
}
function isError(res: CallToolResult): boolean {
  return res.isError === true;
}
function resText(res: CallToolResult): string {
  const first = res.content?.[0];
  return first && first.type === 'text' ? first.text : '';
}
function lastOutContent(): Record<string, unknown> {
  const out = getUndeliveredMessages();
  expect(out).toHaveLength(1);
  return JSON.parse(out[0].content) as Record<string, unknown>;
}

describe('send_voice_message — source_file + validation', () => {
  it('queues a plain request in the standard voice', async () => {
    const res = await sendVoiceMessage.handler({ to: 'peer', text: 'hello there' });
    expect(isError(res)).toBe(false);
    const content = lastOutContent();
    expect(content.text).toBe('hello there');
    expect(content.voice_reply).toEqual({});
  });

  it('marks an explicit expressive request and keeps its style as free text', async () => {
    const res = await sendVoiceMessage.handler({
      to: 'peer',
      text: 'hello there',
      mode: 'expressive',
      style: 'softly, with a smile',
    });
    expect(isError(res)).toBe(false);
    expect(lastOutContent().voice_reply).toEqual({ mode: 'expressive', style: 'softly, with a smile' });
  });

  it('refuses any other mode value without queueing', async () => {
    const res = await sendVoiceMessage.handler({ to: 'peer', text: 'hello there', mode: 'dramatic' });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('Invalid arguments for send_voice_message: mode');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('refuses without queueing when the host has no TTS credentials', async () => {
    process.env.NANOCLAW_TTS_UNAVAILABLE = 'no Google credentials';
    try {
      const res = await sendVoiceMessage.handler({ to: 'peer', text: 'hello there' });
      expect(isError(res)).toBe(true);
      expect(resText(res)).toContain('not available on this host');
      expect(getUndeliveredMessages()).toHaveLength(0);
    } finally {
      delete process.env.NANOCLAW_TTS_UNAVAILABLE;
    }
  });

  it('rejects when neither text nor source_file is given', async () => {
    const res = await sendVoiceMessage.handler({ to: 'peer' });
    expect(isError(res)).toBe(true);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('refuses a source_file outside the workspace (path containment)', async () => {
    const res = await sendVoiceMessage.handler({ to: 'peer', source_file: '/etc/passwd' });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('workspace');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('refuses a relative source_file that escapes the workspace', async () => {
    const res = await sendVoiceMessage.handler({ to: 'peer', source_file: '../../etc/hosts' });
    expect(isError(res)).toBe(true);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('reports a clear error when the source_file is missing', async () => {
    const res = await sendVoiceMessage.handler({ to: 'peer', source_file: '/workspace/agent/does-not-exist.txt' });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('not found');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  describe('source_file over MAX_SOURCE_CHARS', () => {
    const original = '好'.repeat(30_000);
    let dirs: VoiceSourceDirs;

    beforeEach(() => {
      dirs = tempVoiceDirs();
      fs.writeFileSync(path.join(dirs.workspace, 'article.md'), original);
    });
    afterEach(() => {
      fs.rmSync(dirs.root, { recursive: true, force: true });
    });

    it('spoken text carries an explicit truncation notice, not a silent cut', async () => {
      const res = await sendVoice({ to: 'peer', source_file: 'article.md' }, dirs);
      expect(isError(res)).toBe(false);
      const content = lastOutContent();
      const text = content.text as string;
      expect(text).toContain('longer than I can read in one message');
      expect(text.length).toBeLessThan(original.length);
    });

    it('tool result reports the ORIGINAL length and marks it truncated, not the post-slice length', async () => {
      const res = await sendVoice({ to: 'peer', source_file: 'article.md' }, dirs);
      const text = resText(res);
      expect(text).toContain(`${original.length} chars from article.md`);
      expect(text).toContain('TRUNCATED');
      expect(text).not.toContain('24000 chars from article.md');
    });
  });
});

describe('send_voice_message — dialogues', () => {
  const turns = [
    { speaker: '先生', text: 'これは何ですか。' },
    { speaker: '子どもたち', text: 'きゅうりです！' },
    { speaker: '先生', text: 'そうですね。' },
  ];

  it('carries speakers as structured metadata, never as spoken labels', async () => {
    const res = await sendVoiceMessage.handler({ to: 'peer', turns });
    expect(isError(res)).toBe(false);
    const content = lastOutContent();
    const voiceReply = content.voice_reply as Record<string, unknown>;
    expect(voiceReply.turns).toEqual(turns);
    expect(content.text).toBe('これは何ですか。\nきゅうりです！\nそうですね。');
    expect(content.text as string).not.toContain('先生：');
  });

  it('forwards a per-line style so each line can be delivered differently', async () => {
    const res = await sendVoiceMessage.handler({
      to: 'peer',
      turns: [
        { speaker: '先生', text: 'これは何ですか。', style: 'puzzled' },
        { speaker: '子ども', text: 'きゅうりです！', style: 'shouting, proud' },
      ],
    });
    expect(isError(res)).toBe(false);
    const sent = (lastOutContent().voice_reply as Record<string, unknown>).turns as Array<Record<string, unknown>>;
    expect(sent[0]).toMatchObject({ style: 'puzzled' });
    expect(sent[1]).toMatchObject({ style: 'shouting, proud' });
  });

  it('rejects a turn without a speaker rather than guessing one', async () => {
    const res = await sendVoiceMessage.handler({ to: 'peer', turns: [{ text: 'orphan line' }] });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('speaker');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('rejects more speakers than the cast bound', async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ speaker: `s${i}`, text: 'hi' }));
    const res = await sendVoiceMessage.handler({ to: 'peer', turns: many });
    expect(isError(res)).toBe(true);
    expect(resText(res)).toContain('speakers');
  });

  it('leaves the single-speaker path untouched when turns is absent', async () => {
    const res = await sendVoiceMessage.handler({ to: 'peer', text: 'just me talking' });
    expect(isError(res)).toBe(false);
    const voiceReply = lastOutContent().voice_reply as Record<string, unknown>;
    expect(voiceReply.turns).toBeUndefined();
  });
});

describe('send_voice_message — source_file never reads a protected credential file', () => {
  let dirs: VoiceSourceDirs;

  beforeEach(() => {
    dirs = tempVoiceDirs();
    fs.mkdirSync(path.join(dirs.root, 'home', '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dirs.root, 'home', '.claude', '.credentials.json'), 'placeholder-login');
    fs.writeFileSync(path.join(dirs.workspace, '.env'), 'placeholder-env');
    fs.mkdirSync(path.join(dirs.root, 'extra', 'repo', '.aws'), { recursive: true });
    fs.writeFileSync(path.join(dirs.root, 'extra', 'repo', '.aws', 'credentials'), 'placeholder-aws');
    fs.symlinkSync(
      path.join(dirs.root, 'home', '.claude', '.credentials.json'),
      path.join(dirs.workspace, 'notes.txt'),
    );
    fs.writeFileSync(path.join(dirs.workspace, 'chapter-1.md'), 'Once upon a time.');
  });
  afterEach(() => {
    fs.rmSync(dirs.root, { recursive: true, force: true });
  });

  it.each([
    ['a protected name in the workspace', '.env', '.env*'],
    ['a credential file in a mounted directory', 'extra/repo/.aws/credentials', '.aws'],
    ['a symlink pointing at the model login file', 'notes.txt', 'credentials*'],
  ])('refuses %s without reading it or queueing a reply', async (_label, sourceFile, pattern) => {
    const readSpy = spyOn(fs, 'readFileSync');
    try {
      const target = sourceFile.startsWith('extra/') ? path.join(dirs.root, sourceFile) : sourceFile;
      const res = await sendVoice({ to: 'peer', source_file: target }, dirs);
      expect(isError(res)).toBe(true);
      expect(resText(res)).toContain(`protected pattern "${pattern}"`);
      expect(resText(res)).toContain('Credential/secret files are protected');
      expect(readSpy).not.toHaveBeenCalled();
      expect(getUndeliveredMessages()).toHaveLength(0);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('speaks the file that was checked even if its name is re-pointed before the read', async () => {
    const realRead = fs.readFileSync;
    const readSpy = spyOn(fs, 'readFileSync').mockImplementation(((...readArgs: Parameters<typeof fs.readFileSync>) => {
      const chapter = path.join(dirs.workspace, 'chapter-1.md');
      fs.rmSync(chapter);
      fs.symlinkSync(path.join(dirs.workspace, '.env'), chapter);
      readSpy.mockRestore();
      return realRead(...readArgs);
    }) as typeof fs.readFileSync);
    try {
      const res = await sendVoice({ to: 'peer', source_file: 'chapter-1.md' }, dirs);
      expect(isError(res)).toBe(false);
      expect(lastOutContent().text).toBe('Once upon a time.');
    } finally {
      readSpy.mockRestore();
    }
  });

  it('still reads an ordinary workspace file aloud', async () => {
    const res = await sendVoice({ to: 'peer', source_file: 'chapter-1.md' }, dirs);
    expect(isError(res)).toBe(false);
    expect(lastOutContent().text).toBe('Once upon a time.');
  });
});
