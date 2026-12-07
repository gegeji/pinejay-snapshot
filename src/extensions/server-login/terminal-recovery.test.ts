import { describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { terminalBridge, terminalDocument } from './terminal-view.js';
import { defaultLocale, supportedLocales } from '../../shared/i18n/messages.js';
import { terminalRecoveryCopy } from '../../shared/i18n/server-login-copy.js';

function harness({
  savedLocale = 'en',
  browserLanguage = 'en',
  storageFailure,
  embeddedIdentity,
}: {
  savedLocale?: string | null;
  browserLanguage?: string;
  storageFailure?: 'access' | 'read';
  embeddedIdentity?: string;
} = {}) {
  const posted: Array<{ type: string; state: string }> = [];
  let now = 100000;
  const nodes = Object.fromEntries(
    ['terminal', 'backend', 'transport', 'login', 'panel'].map((key) => [
      key,
      {
        textContent: '',
        src: '',
        hidden: true,
        contentWindow: {},
        removeAttribute() {
          this.src = '';
        },
      },
    ]),
  );
  const events: Record<string, (event: any) => void> = {};
  let nonceCount = 0;
  let frameAssignments = 0;
  let frameSrc = '';
  const sockets: Array<{
    emit: (event: string) => void;
    close: () => void;
    send: (input: string) => void;
  }> = [];
  Object.defineProperty(nodes.terminal, 'src', {
    get: () => frameSrc,
    set: (value: string) => {
      frameAssignments++;
      sockets.at(-1)?.close();
      frameSrc = value;
      if (!value) return;
      class Socket {
        listeners: Record<string, () => void> = {};
        close = vi.fn(() => this.emit('close'));
        send = vi.fn();
        constructor(..._args: unknown[]) {
          sockets.push(this);
        }
        addEventListener(event: string, callback: () => void) {
          this.listeners[event] = callback;
        }
        emit(event: string) {
          this.listeners[event]?.();
        }
      }
      const child = { WebSocket: Socket };
      vm.runInNewContext(terminalBridge, {
        window: child,
        URL,
        location: { href: 'https://example.test' + value, origin: 'https://example.test' },
        parent: {
          postMessage: (data: unknown, origin: string) =>
            events.message({ origin, source: nodes.terminal.contentWindow, data }),
        },
      });
      new child.WebSocket('wss://example.test/api/server-login/terminal/client/ws');
    },
  });
  let tick!: () => Promise<void>;
  let status: any = { state: 'running', identity: 'a:1:1:0', windows: 2, panes: 3, deadPanes: 1 };
  const fetch = vi.fn(async (_url: string, _options?: unknown) => ({
    ok: true,
    status: 200,
    json: async () => status,
  }));
  const window = {
    parent: { postMessage: (data: any) => posted.push(data) },
    addEventListener: (name: string, fn: any) => {
      events[name] = fn;
    },
  };
  const context = {
    window,
    document: { getElementById: (id: string) => nodes[id], addEventListener: vi.fn() },
    navigator: { language: browserLanguage },
    get localStorage() {
      if (storageFailure === 'access') throw new Error('Storage unavailable');
      return {
        getItem: () => {
          if (storageFailure === 'read') throw new Error('Storage read denied');
          return savedLocale;
        },
      };
    },
    location: { origin: 'https://example.test', href: 'https://example.test/api/server-login/terminal/' },
    URL,
    crypto: { randomUUID: () => 'nonce-' + ++nonceCount },
    fetch,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: (fn: any) => {
      tick = fn;
    },
    Date: { now: () => now },
  };
  const script = terminalDocument(embeddedIdentity).match(/<script>([\s\S]*?)<\/script>/)![1];
  vm.runInNewContext(script, context);
  return {
    nodes,
    posted,
    fetch,
    events,
    sockets,
    frameAssignments: () => frameAssignments,
    tick: () => tick(),
    advance: (ms: number) => {
      now += ms;
    },
    ready: async () => {
      await new Promise((resolve) => setImmediate(resolve));
    },
    status: (next: any) => {
      status = next;
    },
  };
}
describe('terminal opening', () => {
  it('paints the dark terminal background from the first frame, on the page and on the inner frame', () => {
    const html = terminalDocument();
    expect(html).toContain('html,body{margin:0;height:100%;background:#101214');
    expect(html).toContain('iframe{border:0;width:100%;flex:1;min-height:0;background:#101214}');
  });
  it('sets the inner address as the script runs, before any status query answers', () => {
    const h = harness({ embeddedIdentity: 'a:1:1:0' });
    expect(h.frameAssignments()).toBe(1);
    expect(h.nodes.terminal.src).toContain('identity=a%3A1%3A1%3A0');
    expect(h.nodes.transport.textContent).toBe(terminalRecoveryCopy.en.connecting);
    expect(h.posted).toEqual([{ type: 'terminal-connection', state: 'connecting' }]);
  });
  it('keeps the frame through slow-connection polls and reopens only after a long silence', async () => {
    const h = harness({ embeddedIdentity: 'a:1:1:0' });
    await h.ready();
    for (let i = 0; i < 5; i++) {
      h.advance(2000);
      await h.tick();
    }
    expect(h.frameAssignments()).toBe(1);
    expect(h.sockets[0].close).not.toHaveBeenCalled();
    expect(h.nodes.transport.textContent).toBe(terminalRecoveryCopy.en.connecting);
    h.advance(30000);
    await h.tick();
    expect(h.frameAssignments()).toBe(2);
  });
  it('says connecting, not reconnecting, when the first attempt fails and reconnecting only after it was up', async () => {
    const h = harness({ embeddedIdentity: 'a:1:1:0' });
    await h.ready();
    h.sockets[0].close();
    expect(h.nodes.transport.textContent).toBe(terminalRecoveryCopy.en.connecting);
    h.advance(5000);
    await h.tick();
    expect(h.frameAssignments()).toBe(2);
    expect(h.nodes.transport.textContent).toBe(terminalRecoveryCopy.en.connecting);
    h.sockets[1].emit('message');
    expect(h.nodes.transport.textContent).toBe(terminalRecoveryCopy.en.connected);
    h.sockets[1].close();
    expect(h.nodes.transport.textContent).toBe(terminalRecoveryCopy.en.reconnecting);
    expect(h.posted.map((item) => item.state)).toEqual(['connecting', 'connecting', 'connected', 'reconnecting']);
  });
  it('reports a stopped session to the panel page', async () => {
    const h = harness({ embeddedIdentity: 'a:1:1:0' });
    await h.ready();
    h.status({ state: 'missing' });
    await h.tick();
    expect(h.posted.at(-1)).toEqual({ type: 'terminal-connection', state: 'stopped' });
  });
});
describe('terminal recovery', () => {
  it.each(['en-US', 'ja', 'zh-HK'])(
    'uses the shared default without a saved locale despite browser %s',
    async (browserLanguage) => {
      const h = harness({ savedLocale: null, browserLanguage });
      await h.ready();
      h.sockets[0].emit('message');
      expect(h.nodes.panel.textContent).toBe(terminalRecoveryCopy[defaultLocale].title);
      expect(h.nodes.transport.textContent).toBe(terminalRecoveryCopy[defaultLocale].connected);
    },
  );
  it.each(supportedLocales)('honors the saved panel locale %s', async (savedLocale) => {
    const h = harness({ savedLocale });
    await h.ready();
    h.sockets[0].emit('message');
    expect(h.nodes.transport.textContent).toBe(terminalRecoveryCopy[savedLocale].connected);
  });
  it.each(['en-US', 'zh-TW', 'constructor'])(
    'uses the shared default for unsupported saved locale %s',
    async (savedLocale) => {
      const h = harness({ savedLocale });
      await h.ready();
      expect(h.nodes.panel.textContent).toBe(terminalRecoveryCopy[defaultLocale].title);
    },
  );
  it.each(['access', 'read'] as const)(
    'uses the shared default when privacy mode denies storage %s',
    async (storageFailure) => {
      const h = harness({ storageFailure });
      await h.ready();
      h.sockets[0].emit('message');
      expect(h.nodes.transport.textContent).toBe(terminalRecoveryCopy[defaultLocale].connected);
    },
  );
  it.each(['unknown', 'query failure'])(
    'does not reload a connected socket after %s health recovers',
    async (failure) => {
      const h = harness();
      await h.ready();
      const original = h.nodes.terminal.src;
      h.sockets[0].emit('message');
      if (failure === 'unknown') h.status({ state: 'unknown' });
      else h.fetch.mockRejectedValueOnce(new Error('status helper unavailable'));
      await h.tick();
      expect(h.nodes.backend.textContent).toContain('unknown');
      expect(h.nodes.transport.textContent).toBe('Terminal connected');
      h.status({ state: 'running', identity: 'a:1:1:0', windows: 2, panes: 3, deadPanes: 1 });
      h.advance(5000);
      await h.tick();
      expect(h.nodes.terminal.src).toBe(original);
      expect(h.frameAssignments()).toBe(1);
      expect(h.sockets[0].close).not.toHaveBeenCalled();
    },
  );
  it('detects a stale heartbeat even while a health query is pending', async () => {
    const h = harness();
    await h.ready();
    h.sockets[0].emit('message');
    let reject!: (error: Error) => void;
    h.fetch.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const pending = h.tick();
    h.advance(90001);
    await h.tick();
    expect(h.nodes.transport.textContent).toBe(terminalRecoveryCopy.en.reconnecting);
    expect(h.frameAssignments()).toBe(1);
    reject(new Error('status helper unavailable'));
    await pending;
    await h.tick();
    expect(h.frameAssignments()).toBe(2);
  });
  it('reloads after a real socket close with the original identity and without replaying input', async () => {
    const h = harness();
    await h.ready();
    const original = new URL(h.nodes.terminal.src, 'https://example.test');
    h.sockets[0].emit('message');
    h.sockets[0].send('user input');
    h.sockets[0].close();
    h.fetch.mockRejectedValueOnce(new Error('Host unavailable'));
    await h.tick();
    h.advance(5000);
    await h.tick();
    const reloaded = new URL(h.nodes.terminal.src, 'https://example.test');
    expect(reloaded.searchParams.get('identity')).toBe(original.searchParams.get('identity'));
    expect(reloaded.searchParams.get('bridge')).not.toBe(original.searchParams.get('bridge'));
    expect(h.frameAssignments()).toBe(2);
    expect(h.sockets[1].send).not.toHaveBeenCalled();
    expect(h.fetch.mock.calls.every((call) => call[0] === '/api/server-login/terminal/status')).toBe(true);
  });
  it('halts on missing tmux and never starts a replacement during later polls', async () => {
    const h = harness();
    await h.ready();
    h.status({ state: 'missing' });
    await h.tick();
    const calls = h.fetch.mock.calls.length;
    h.advance(120000);
    await h.tick();
    expect(h.fetch).toHaveBeenCalledTimes(calls);
    expect(h.nodes.terminal.src).toBe('');
  });
  it('keeps one backend identity and stops on a replacement without opening it', async () => {
    const h = harness();
    await h.ready();
    expect(h.nodes.terminal.src).toContain('identity=a%3A1%3A1%3A0');
    h.status({ state: 'running', identity: 'a:1:1:1', windows: 1, panes: 1, deadPanes: 0 });
    await h.tick();
    expect(h.nodes.terminal.src).toBe('');
    expect(h.nodes.backend.textContent).toContain('changed');
  });
  it('reports query failure as unknown and auth expiry as an explicit login gate', async () => {
    const h = harness();
    await h.ready();
    h.fetch.mockRejectedValueOnce(new Error('offline'));
    await h.tick();
    expect(h.nodes.backend.textContent).toContain('unknown');
    h.fetch.mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}) });
    await h.tick();
    expect(h.nodes.login.hidden).toBe(false);
    expect(h.nodes.terminal.src).toBe('');
  });
  it('rejects forged connection events and does not equate live session with task success', async () => {
    const h = harness();
    await h.ready();
    h.events.message({
      origin: 'https://evil.test',
      source: h.nodes.terminal.contentWindow,
      data: { type: 'terminal-transport', nonce: 'nonce-1', state: 'connected' },
    });
    expect(h.nodes.transport.textContent).not.toBe('Terminal connected');
    h.events.message({
      origin: 'https://example.test',
      source: h.nodes.terminal.contentWindow,
      data: { type: 'terminal-transport', nonce: 'nonce-1', state: 'connected' },
    });
    expect(h.nodes.transport.textContent).toBe('Terminal connected');
    expect(h.nodes.backend.textContent).toContain('1 exited');
  });
  it('installs bounded non-disruptive updates and preserves explicit group cleanup', () => {
    const service = readFileSync(new URL('../../../setup/web-terminal.service', import.meta.url), 'utf8');
    const installer = readFileSync(new URL('../../../setup/install-web-terminal.sh', import.meta.url), 'utf8');
    expect(service).toContain('MemoryMax=16G');
    expect(service).toContain('MemoryHigh=12G');
    expect(service).toContain('OOMPolicy=continue');
    expect(service).toContain('KillMode=control-group');
    expect(installer).toContain('--live-update');
    expect(installer).toContain('pinejay-terminal-status');
  });
});
