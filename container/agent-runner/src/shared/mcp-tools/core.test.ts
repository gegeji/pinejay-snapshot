import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { initTestSessionDb, closeSessionDb, getInboundDb } from '../../core/db/connection.js';
import { setCurrentTurn } from '../../core/db/current-turn.js';
import { getUndeliveredMessages } from '../../core/db/messages-out.js';
import { getSessionRouting } from '../../core/db/session-routing.js';
import { addReaction, editMessage, resolveRouting, sendFileBatch, sendMessage, type SendFileDirs } from './core.js';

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

describe('send_message MCP tool — in_reply_to plumbing', () => {
  it('uses the current inbound reply address for default sends, preserving explicit destinations', async () => {
    const inbound = getInboundDb();
    inbound
      .prepare(
        "INSERT INTO session_routing (id,channel_type,platform_id,thread_id) VALUES (1,'telegram','telegram:-100','topic-old')",
      )
      .run();
    inbound
      .prepare(
        "INSERT INTO destinations (name,display_name,type,channel_type,platform_id) VALUES ('original','Original','channel','telegram','telegram:-100')",
      )
      .run();
    inbound
      .prepare(
        "INSERT INTO messages_in (id,seq,kind,timestamp,status,trigger,channel_type,platform_id,thread_id,content) VALUES ('redirected',2,'chat',?,'pending',1,'nanoclaw-test-capture','capture:current',NULL,'{}')",
      )
      .run(new Date().toISOString());
    setCurrentTurn({
      classification: 'chat',
      sessionId: 's1',
      inReplyTo: 'redirected',
      contributorIds: ['redirected'],
    });
    expect(resolveRouting('current')).toMatchObject({
      channel_type: 'nanoclaw-test-capture',
      platform_id: 'capture:current',
      thread_id: null,
    });
    expect(resolveRouting('original')).toMatchObject({
      channel_type: 'telegram',
      platform_id: 'telegram:-100',
      thread_id: 'topic-old',
    });
    await sendMessage.handler({ text: 'captured reply' });
    expect(getUndeliveredMessages()[0]).toMatchObject({
      channel_type: 'nanoclaw-test-capture',
      platform_id: 'capture:current',
      in_reply_to: 'redirected',
    });
    inbound
      .prepare(
        "INSERT INTO messages_in (id,seq,kind,timestamp,status,trigger,channel_type,platform_id,content) VALUES ('background',4,'task',?,'pending',1,'nanoclaw-test-capture','capture:current','{}')",
      )
      .run(new Date().toISOString());
    setCurrentTurn({ classification: 'task', sessionId: 's1', taskId: 'background', inReplyTo: 'background' });
    expect(resolveRouting('current')).toMatchObject({
      channel_type: 'nanoclaw-test-capture',
      platform_id: 'capture:current',
      thread_id: null,
    });
  });

  it('sends a routed task to its own route even after the user spoke on another binding', async () => {
    const inbound = getInboundDb();
    inbound
      .prepare(
        "INSERT INTO session_routing (id,channel_type,platform_id,thread_id) VALUES (1,'wechat','wechat:user',NULL)",
      )
      .run();
    inbound
      .prepare(
        "INSERT INTO messages_in (id,seq,kind,timestamp,status,trigger,channel_type,platform_id,thread_id,content) VALUES ('weekly',2,'task',?,'pending',1,'telegram','telegram:-100','telegram:-100:9','{}')",
      )
      .run(new Date().toISOString());
    setCurrentTurn({ classification: 'task', sessionId: 's1', taskId: 'weekly' });
    await sendMessage.handler({ text: 'weekly push' });
    expect(getUndeliveredMessages()[0]).toMatchObject({
      channel_type: 'telegram',
      platform_id: 'telegram:-100',
      thread_id: 'telegram:-100:9',
    });
  });

  it('keeps the session route for a task seeded without a route', () => {
    const inbound = getInboundDb();
    inbound
      .prepare(
        "INSERT INTO session_routing (id,channel_type,platform_id,thread_id) VALUES (1,'telegram','telegram:-100','topic-old')",
      )
      .run();
    inbound
      .prepare(
        "INSERT INTO messages_in (id,seq,kind,timestamp,status,trigger,content) VALUES ('unrouted',2,'task',?,'pending',1,'{}')",
      )
      .run(new Date().toISOString());
    setCurrentTurn({ classification: 'task', sessionId: 's1', taskId: 'unrouted' });
    expect(resolveRouting(undefined)).toMatchObject({
      channel_type: 'telegram',
      platform_id: 'telegram:-100',
      thread_id: 'topic-old',
    });
  });

  it('retries a transient routing read instead of pretending the session has no destination', () => {
    const inbound = getInboundDb();
    inbound
      .prepare("INSERT INTO session_routing (id,channel_type,platform_id) VALUES (1,'telegram','telegram:-100')")
      .run();
    const prepare = spyOn(inbound, 'prepare').mockImplementationOnce(() => {
      throw Object.assign(new Error('journal active'), { code: 'SQLITE_READONLY_ROLLBACK' });
    });
    try {
      expect(getSessionRouting()).toMatchObject({ platform_id: 'telegram:-100' });
    } finally {
      prepare.mockRestore();
    }
  });

  it('does not hide a corrupt routing database as an absent destination', () => {
    const prepare = spyOn(getInboundDb(), 'prepare').mockImplementation(() => {
      throw Object.assign(new Error('corrupt database'), { code: 'SQLITE_CORRUPT' });
    });
    try {
      expect(() => getSessionRouting()).toThrow('corrupt database');
    } finally {
      prepare.mockRestore();
    }
  });

  it('stamps current batch in_reply_to on outbound rows', async () => {
    setCurrentTurn({
      classification: 'chat',
      sessionId: 'session-1',
      inReplyTo: 'inbound-msg-1',
    });

    await sendMessage.handler({ to: 'peer', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('inbound-msg-1');
  });

  it('writes null when no batch is active', async () => {
    await sendMessage.handler({ to: 'peer', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBeNull();
  });
});

describe('resolveRouting — literal "current" treated as unspecified', () => {
  it('resolves to the session-bound conversation, same as omitting `to`', () => {
    getInboundDb()
      .prepare(`INSERT INTO session_routing (id, channel_type, platform_id, thread_id) VALUES (1, ?, ?, ?)`)
      .run('telegram', 'telegram:123', 'telegram:123:5');

    const withCurrent = resolveRouting('current');
    const withOmitted = resolveRouting(undefined);

    expect(withCurrent).toEqual(withOmitted);
    expect('error' in withCurrent).toBe(false);
    if (!('error' in withCurrent)) {
      expect(withCurrent.channel_type).toBe('telegram');
      expect(withCurrent.platform_id).toBe('telegram:123');
      expect(withCurrent.resolvedName).toBe('(current conversation)');
    }
  });

  it('falls back to the single configured destination when there is no session routing', () => {
    const routing = resolveRouting('current');
    expect('error' in routing).toBe(false);
    if (!('error' in routing)) {
      expect(routing.resolvedName).toBe('peer');
    }
  });

  it('still resolves a real destination name normally — "current" is a narrow special-case, not a bypass', () => {
    const routing = resolveRouting('peer');
    expect('error' in routing).toBe(false);
    if (!('error' in routing)) {
      expect(routing.resolvedName).toBe('peer');
    }
  });
});

describe('send_file — protected credential files stay in the container', () => {
  let root: string;
  let dirs: SendFileDirs;

  function write(relative: string, body = 'fixture'): string {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
    return target;
  }
  function link(relative: string, target: string): string {
    const at = path.join(root, relative);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at);
    return at;
  }
  function text(res: { content?: Array<{ type: string; text?: string }> }): string {
    const first = res.content?.[0];
    return first && first.type === 'text' ? (first.text ?? '') : '';
  }
  function expectRefused(res: Awaited<ReturnType<typeof sendFileBatch>>, pattern: string): void {
    expect(res.isError).toBe(true);
    expect(text(res)).toContain(`protected pattern "${pattern}"`);
    expect(text(res)).toContain('Credential/secret files are protected');
    expect(fs.readdirSync(dirs.outbox)).toEqual([]);
    expect(getUndeliveredMessages()).toHaveLength(0);
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'send-file-guard-')));
    dirs = { workspace: path.join(root, 'agent'), outbox: path.join(root, 'outbox') };
    fs.mkdirSync(dirs.workspace, { recursive: true });
    fs.mkdirSync(dirs.outbox, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('refuses a protected file named directly, by absolute or relative path', async () => {
    const credentials = write('home/.claude/.credentials.json');
    expectRefused(await sendFileBatch({ to: 'peer', files: [{ path: credentials }] }, dirs), 'credentials*');
    write('agent/.env');
    expectRefused(await sendFileBatch({ to: 'peer', files: [{ path: '.env' }] }, dirs), '.env*');
  });

  it('refuses a relative path that climbs out of the workspace into a protected directory', async () => {
    write('home/.ssh/config');
    expectRefused(await sendFileBatch({ to: 'peer', files: [{ path: '../home/.ssh/config' }] }, dirs), '.ssh');
  });

  it('refuses an innocently named symlink that points at a protected file', async () => {
    const secret = write('mounted-repo/.env.production');
    link('agent/notes.txt', secret);
    expectRefused(await sendFileBatch({ to: 'peer', files: [{ path: 'notes.txt' }] }, dirs), '.env*');
  });

  it('refuses a file reached through a symlinked directory', async () => {
    write('home/.ssh/id_ed25519.txt');
    link('agent/docs', path.join(root, 'home/.ssh'));
    expectRefused(await sendFileBatch({ to: 'peer', files: [{ path: 'docs/id_ed25519.txt' }] }, dirs), '.ssh');
  });

  it("refuses the Codex login store, which only Codex's own hook protects natively", async () => {
    const auth = write('home/.codex-auth/auth.json');
    link('home/.codex/auth.json', auth);
    expectRefused(
      await sendFileBatch({ to: 'peer', files: [{ path: path.join(root, 'home/.codex/auth.json') }] }, dirs),
      '.codex-auth',
    );
  });

  it('sends nothing from a batch when any one file is protected', async () => {
    write('agent/chart.png');
    write('agent/server.pem');
    expectRefused(
      await sendFileBatch({ to: 'peer', files: [{ path: 'chart.png' }, { path: 'server.pem' }] }, dirs),
      '.pem',
    );
  });

  it('refuses a directory instead of staging a half-written outbox entry', async () => {
    fs.mkdirSync(path.join(dirs.workspace, 'reports'));
    const res = await sendFileBatch({ to: 'peer', files: [{ path: 'reports' }] }, dirs);
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('not a regular file');
    expect(fs.readdirSync(dirs.outbox)).toEqual([]);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('still sends ordinary workspace files, and files outside the workspace such as temp output', async () => {
    write('agent/report.txt', 'quarterly');
    write('agent/credentials-notes.md', 'notes');
    const temp = write('tmp/weather-123456789abc.png', 'png');
    const res = await sendFileBatch(
      { to: 'peer', text: 'here', files: [{ path: 'report.txt' }, { path: 'credentials-notes.md' }, { path: temp }] },
      dirs,
    );
    expect(res.isError).toBeUndefined();
    const rows = getUndeliveredMessages();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].content)).toEqual({
      text: 'here',
      files: ['report.txt', 'credentials-notes.md', 'weather-123456789abc.png'],
    });
    const staged = path.join(dirs.outbox, rows[0].id);
    expect(fs.readFileSync(path.join(staged, 'report.txt'), 'utf8')).toBe('quarterly');
    expect(fs.readFileSync(path.join(staged, 'weather-123456789abc.png'), 'utf8')).toBe('png');
  });

  it('sends the file that was checked even if its name is re-pointed before the copy', async () => {
    write('agent/report.txt', 'placeholder-report');
    const secret = write('agent/server.pem', 'placeholder-secret');
    const realMkdir = fs.mkdirSync;
    const mkdirSpy = spyOn(fs, 'mkdirSync').mockImplementation(((...mkdirArgs: Parameters<typeof fs.mkdirSync>) => {
      const name = path.join(dirs.workspace, 'report.txt');
      fs.rmSync(name);
      fs.symlinkSync(secret, name);
      mkdirSpy.mockRestore();
      return realMkdir(...mkdirArgs);
    }) as typeof fs.mkdirSync);
    try {
      const res = await sendFileBatch({ to: 'peer', files: [{ path: 'report.txt' }] }, dirs);
      expect(res.isError).toBeUndefined();
      const [row] = getUndeliveredMessages();
      expect(fs.readFileSync(path.join(dirs.outbox, row.id, 'report.txt'), 'utf8')).toBe('placeholder-report');
    } finally {
      mkdirSpy.mockRestore();
    }
  });

  describe('runtime credential files from the environment', () => {
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
      for (const name of ['HOME', 'CODEX_HOME', 'AGENTLY_CLI_CONFIG_DIR']) saved[name] = process.env[name];
      process.env.HOME = path.join(root, 'home');
      process.env.CODEX_HOME = path.join(root, 'home', '.codex');
      process.env.AGENTLY_CLI_CONFIG_DIR = path.join(root, 'home', '.local', 'share', 'agently-cli');
    });
    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    it.each(['config.json', 'bootstrap_token.enc', 'Config.JSON'])(
      'refuses the Agently mail state file %s',
      async (name) => {
        write(`home/.local/share/agently-cli/${name.toLowerCase()}`);
        const target = path.join(root, 'home', '.local', 'share', 'agently-cli', name);
        expectRefused(await sendFileBatch({ to: 'peer', files: [{ path: target }] }, dirs), name.toLowerCase());
      },
    );

    it('refuses the Codex config under a different letter case', async () => {
      write('home/.codex/config.toml');
      const target = path.join(root, 'home', '.codex', 'CONFIG.TOML');
      expectRefused(await sendFileBatch({ to: 'peer', files: [{ path: target }] }, dirs), 'config.toml');
    });

    it('still sends an ordinary config.json from the workspace', async () => {
      write('agent/config.json', '{}');
      const res = await sendFileBatch({ to: 'peer', files: [{ path: 'config.json' }] }, dirs);
      expect(res.isError).toBeUndefined();
    });
  });

  it('sends an ordinary file through a symlink under the name the agent used', async () => {
    const target = write('mounted-kb/book.epub', 'epub');
    link('agent/book-link.epub', target);
    const res = await sendFileBatch({ to: 'peer', files: [{ path: 'book-link.epub' }] }, dirs);
    expect(res.isError).toBeUndefined();
    const [row] = getUndeliveredMessages();
    expect(JSON.parse(row.content).files).toEqual(['book-link.epub']);
    expect(fs.readFileSync(path.join(dirs.outbox, row.id, 'book-link.epub'), 'utf8')).toBe('epub');
  });
});

describe('edit_message and add_reaction message ids', () => {
  it('takes a message id sent as a string of digits as that id', async () => {
    const edit = await editMessage.handler({ messageId: '42', text: 'fixed' });
    expect(edit.content[0]).toEqual({ type: 'text', text: 'Error: Message #42 not found' });
    const react = await addReaction.handler({ messageId: '42', emoji: 'thumbs_up' });
    expect(react.content[0]).toEqual({ type: 'text', text: 'Error: Message #42 not found' });
  });

  it('rejects a message id that is not a number', async () => {
    const result = await editMessage.handler({ messageId: 'msg-42', text: 'fixed' });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('Invalid arguments for edit_message: messageId'),
    });
  });
});
