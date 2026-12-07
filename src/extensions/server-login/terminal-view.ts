import { defaultLocale, supportedLocales } from '../../shared/i18n/messages.js';
import { terminalRecoveryCopy } from '../../shared/i18n/server-login-copy.js';

export const terminalBackground = '#101214';

export const terminalPageStyle = `<style>html,body{background:${terminalBackground} !important}</style>`;

export const terminalBridge = `(() => {
  const nonce = new URL(location.href).searchParams.get('bridge');
  const Native = window.WebSocket;
  const notify = state => parent.postMessage({type:'terminal-transport', nonce, state}, location.origin);
  window.WebSocket = class extends Native {
    constructor(...args) {
      const url = new URL(args[0], location.href);
      url.searchParams.set('identity', new URL(location.href).searchParams.get('identity') || '');
      args[0] = url.href;
      super(...args);
      this.addEventListener('message', () => notify('connected'));
      this.addEventListener('close', () => notify('disconnected'));
      this.addEventListener('error', () => notify('disconnected'));
    }
  };
})();`;

export const terminalController = `(() => {
  const copy = window.terminalCopy;
  let language = window.terminalLocales.defaultLocale;
  try {
    const saved = localStorage.getItem('nanoclaw-locale');
    if (window.terminalLocales.supportedLocales.includes(saved)) language = saved;
  } catch {}
  const c = copy[language];
  document.title = c.title;
  const frame = document.getElementById('terminal');
  const transport = document.getElementById('transport');
  const backend = document.getElementById('backend');
  const login = document.getElementById('login');
  login.textContent = c.login;
  document.getElementById('panel').textContent = c.title;
  frame.title = c.title;
  // The identity comes from the address or from the Host, which read it when serving this page.
  let identity = new URL(location.href).searchParams.get('identity') || window.terminalIdentity || '';
  let nonce = '', halted = false, connected = false, everConnected = false, retry = false;
  let nextAttempt = 0, attempts = 0, lastSignal = 0, openedAt = 0, busy = false;
  // The panel page shows its own status from this message, never from the iframe load event.
  function show(state, text) {
    transport.textContent = text || c[state];
    if (window.parent && window.parent !== window) window.parent.postMessage({type:'terminal-connection', state}, location.origin);
  }
  backend.textContent = c.unknown;
  function disconnect() {
    connected = false; retry = true;
    // A first attempt that has not connected yet is still connecting, not a lost connection.
    if (everConnected) show('reconnecting');
  }
  function halt(text) {
    halted = true; connected = false; frame.removeAttribute('src');
    show('stopped', text);
  }
  function open() {
    nonce = crypto.randomUUID(); retry = false; connected = false; openedAt = Date.now();
    nextAttempt = openedAt + Math.min(30000, 1000 * 2 ** Math.min(attempts++, 5));
    show(everConnected ? 'reconnecting' : 'connecting');
    frame.src = '/api/server-login/terminal/client/?bridge=' + nonce + '&identity=' + encodeURIComponent(identity);
  }
  window.addEventListener('message', event => {
    if (event.origin !== location.origin || event.source !== frame.contentWindow ||
      event.data?.type !== 'terminal-transport' || event.data.nonce !== nonce || halted) return;
    if (event.data.state === 'connected') {
      connected = true; everConnected = true; retry = false; attempts = 0; lastSignal = Date.now(); show('connected');
    } else if (event.data.state === 'disconnected') disconnect();
  });
  async function check() {
    if (halted) return;
    // Transport liveness does not depend on the status helper or a pending health query.
    if (connected && Date.now() - lastSignal > 90000) disconnect();
    if (busy) return;
    busy = true;
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 4000);
    try {
      const response = await fetch('/api/server-login/terminal/status', {cache:'no-store', signal:abort.signal});
      if (response.status === 401 || response.status === 403) {
        login.href = '/runtime/login?next=' + encodeURIComponent('/api/server-login/terminal/' + (identity ? '?identity=' + encodeURIComponent(identity) : ''));
        backend.textContent = c.unknown; login.hidden = false; halt(c.auth); return;
      }
      if (!response.ok) throw new Error('status');
      const status = await response.json();
      if (status.state === 'missing') { backend.textContent = c.missing; halt(c.stopped); return; }
      if (status.state !== 'running') throw new Error('unknown');
      if (identity && identity !== status.identity) { backend.textContent = c.changed; halt(c.stopped); return; }
      identity = status.identity;
      backend.textContent = c.running.replace('{windows}', status.windows).replace('{panes}', status.panes).replace('{dead}', status.deadPanes);
      // Polling never replaces a frame that is still loading: only a reported loss, or a
      // frame that has stayed silent far longer than a slow connection takes, opens it again.
      const now = Date.now();
      if (!connected && now >= nextAttempt && (openedAt === 0 || retry || now - openedAt > 30000)) open();
    } catch { backend.textContent = c.unknown; }
    finally { clearTimeout(timeout); busy = false; }
  }
  window.addEventListener('offline', () => { backend.textContent = c.unknown; disconnect(); });
  window.addEventListener('online', () => { nextAttempt = 0; void check(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void check(); });
  if (identity) open(); else show('connecting');
  void check(); setInterval(check, 2000);
})();`;

export function terminalDocument(identity = ''): string {
  const copy = JSON.stringify(terminalRecoveryCopy).replace(/</g, '\\u003c');
  const locales = JSON.stringify({ defaultLocale, supportedLocales }).replace(/</g, '\\u003c');
  const known = JSON.stringify(identity).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Terminal</title><style>html,body{margin:0;height:100%;background:${terminalBackground};color:#e6e6e6;font:13px system-ui}body{display:flex;flex-direction:column}header{padding:8px 12px;display:flex;gap:16px;flex-wrap:wrap}a{color:#9bc7ff}iframe{border:0;width:100%;flex:1;min-height:0;background:${terminalBackground}}</style></head><body><header role="status" aria-live="polite"><span id="transport"></span><span id="backend"></span><a id="login" href="/runtime/login" target="_top" hidden></a><a id="panel" href="/runtime/server-login" target="_top"></a></header><iframe id="terminal" allow="clipboard-read; clipboard-write"></iframe><script>window.terminalCopy=${copy};window.terminalLocales=${locales};window.terminalIdentity=${known};${terminalController}</script></body></html>`;
}
