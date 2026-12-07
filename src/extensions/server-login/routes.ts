import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { LoginSessions, terminalBase } from './session.js';
import { terminalHealth, type TerminalHealth } from './terminal.js';
import { terminalBridge, terminalDocument, terminalPageStyle } from './terminal-view.js';

const prefix = '/api/server-login';
export function createLoginRoutes(
  sessions: LoginSessions,
  health: () => Promise<TerminalHealth> = terminalHealth,
): BoardRoute {
  const sockets = new Set<Duplex>();
  const viewer = (pathname: string) => /^\/api\/server-login\/view\/([a-f0-9]{48})\/(.*)$/.exec(pathname);
  const terminalPage = (pathname: string) =>
    pathname.startsWith(`${terminalBase}/`) && pathname !== `${terminalBase}/ws`;
  const json = (res: http.ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  return {
    name: 'server-login',
    pathPrefix: prefix,
    endpoints: [
      {
        method: 'GET',
        path: '/api/server-login',
        access: 'read',
        purpose: 'Current and recent server login sessions.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'GET',
        path: '/api/server-login/terminal/status',
        access: 'read',
        purpose: 'Health of the login terminal.',
        response: 'TerminalHealth (extensions/server-login/terminal.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'GET',
        path: '/api/server-login/terminal/',
        access: 'read',
        purpose: 'Login terminal host page (HTML).',
        request: 'identity',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'GET',
        path: '/api/server-login/terminal/client/',
        access: 'read',
        purpose: 'Proxied terminal client page (HTML).',
        request: 'identity (must be the running one)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'GET',
        path: '/api/server-login/terminal/*',
        access: 'read',
        purpose: 'Assets of the proxied terminal.',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'GET',
        path: '/api/server-login/view/:id/*',
        access: 'read',
        purpose: 'Proxied remote desktop viewer of a login session.',
        auth: 'Public listener only; the local listener answers 401.',
        example: '/api/server-login/view/0123456789abcdef0123456789abcdef0123456789abcdef/vnc.html',
      },
      {
        method: 'POST',
        path: '/api/server-login/start/x',
        access: 'write',
        purpose: 'Start a x login session.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'POST',
        path: '/api/server-login/start/claude',
        access: 'write',
        purpose: 'Start a claude login session.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'POST',
        path: '/api/server-login/start/terminal',
        access: 'write',
        purpose: 'Start a terminal login session.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'POST',
        path: '/api/server-login/start/claude-code',
        access: 'write',
        purpose: 'Start a claude-code login session.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'POST',
        path: '/api/server-login/start/claude-code-token',
        access: 'write',
        purpose: 'Start a claude-code-token login session.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'POST',
        path: '/api/server-login/start/browser',
        access: 'write',
        purpose: 'Start a browser login session.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'POST',
        path: '/api/server-login/start/claude-desktop',
        access: 'write',
        purpose: 'Start a claude-desktop login session.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'POST',
        path: '/api/server-login/stop/:id',
        access: 'write',
        purpose: 'Stop a login session.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'POST',
        path: '/api/server-login/extend/:id',
        access: 'write',
        purpose: 'Extend a temporary login session.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'POST',
        path: '/api/server-login/save-x/:id',
        access: 'write',
        purpose: 'Save the X profile of a login session.',
        response: '{session: LoginStatus | null, sessions: LoginStatus[]} (extensions/server-login/session.ts)',
        auth: 'Public listener only; the local listener answers 401.',
      },
      {
        method: 'GET',
        path: '/api/server-login/view/:id/websockify',
        access: 'write',
        purpose: 'Remote desktop connection of a login session.',
        auth: 'Public listener only; the local listener answers 401.',
        stream: 'websocket',
        example: '/api/server-login/view/0123456789abcdef0123456789abcdef0123456789abcdef/websockify',
      },
      {
        method: 'GET',
        path: '/api/server-login/terminal/ws',
        access: 'write',
        purpose: 'Terminal connection.',
        auth: 'Public listener only; the local listener answers 401.',
        stream: 'websocket',
      },
      {
        method: 'GET',
        path: '/api/server-login/terminal/client/ws',
        access: 'write',
        purpose: 'Terminal connection of the proxied client.',
        request: 'identity',
        auth: 'Public listener only; the local listener answers 401.',
        stream: 'websocket',
      },
    ],
    tokenExempt: (method, pathname) => method === 'GET' && (!!viewer(pathname) || terminalPage(pathname)),
    async handle(method, pathname, req, res, context) {
      if (context.listener !== 'public') {
        json(res, 401, { error: 'login_public_required' });
        return true;
      }
      if (method === 'GET' && pathname === prefix) {
        json(res, 200, { session: sessions.status(), sessions: sessions.list() });
        return true;
      }
      if (method === 'GET' && pathname === `${terminalBase}/status`) {
        json(res, 200, await health());
        return true;
      }
      if (method === 'GET' && pathname === `${terminalBase}/`) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': "frame-ancestors 'self'",
          'referrer-policy': 'no-referrer',
        });
        const named = new URL(req.url ?? '/', 'http://localhost').searchParams.get('identity');
        const state = named ? null : await health().catch(() => null);
        res.end(terminalDocument(named || (state?.state === 'running' ? state.identity : '')));
        return true;
      }
      if (method === 'GET' && pathname === `${terminalBase}/client/`) {
        const expected = new URL(req.url ?? '/', 'http://localhost').searchParams.get('identity');
        const state = await health();
        if (state.state !== 'running' || state.identity !== expected) {
          json(res, 409, { error: 'login_terminal_changed' });
          return true;
        }
      }
      const match = viewer(pathname);
      const terminal = terminalPage(pathname) ? sessions.terminalStatus() : null;
      if (method === 'GET' && (match || terminalPage(pathname))) {
        const endpoint = sessions.endpoint(terminal?.id ?? match?.[1] ?? '');
        if (
          !endpoint ||
          (!terminal && (!match?.[2] || match[2] === 'websockify' || sessions.get(match[1])?.purpose === 'terminal'))
        ) {
          json(res, 404, { error: 'login_not_found' });
          return true;
        }
        const { authorization, ...address } = endpoint;
        const headers: Record<string, string> = { host: req.headers.host ?? '' };
        if (authorization) headers.authorization = authorization;
        const upstream = http.get(
          {
            ...address,
            path: terminal ? pathname.replace(`${terminalBase}/client/`, `${terminalBase}/`) : `/${match![2]}`,
            headers,
            timeout: 10_000,
          },
          (reply) => {
            res.writeHead(reply.statusCode ?? 502, {
              'content-type': reply.headers['content-type'] ?? 'application/octet-stream',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
              'referrer-policy': 'no-referrer',
              'content-security-policy': "frame-ancestors 'self'",
            });
            if (terminal && pathname === `${terminalBase}/client/` && reply.statusCode === 200) {
              let html = '';
              reply.setEncoding('utf8');
              reply.on('data', (chunk) => {
                html += chunk;
              });
              reply.on('end', () =>
                res.end(
                  html
                    .replace(/<head([^>]*)>/i, `<head$1>${terminalPageStyle}<script>${terminalBridge}</script>`)
                    .replaceAll(`${terminalBase}/`, `${terminalBase}/client/`),
                ),
              );
            } else reply.pipe(res);
          },
        );
        upstream.on('timeout', () => upstream.destroy());
        upstream.on('error', () => {
          if (!res.headersSent) json(res, 502, { error: 'login_unavailable' });
          else res.destroy();
        });
        res.once('close', () => upstream.destroy());
        return true;
      }
      if (method !== 'POST') return false;
      const action = pathname.slice(prefix.length);
      if (
        ![
          '/start/x',
          '/start/claude',
          '/start/terminal',
          '/start/claude-code',
          '/start/claude-code-token',
          '/start/browser',
          '/start/claude-desktop',
        ].includes(action) &&
        !/^\/stop\/[a-f0-9]{48}$/.test(action) &&
        !/^\/save-x\/[a-f0-9]{48}$/.test(action) &&
        !/^\/extend\/[a-f0-9]{48}$/.test(action)
      )
        return false;
      try {
        context.recordAudit({
          actorKind: 'user',
          actorId: context.actorId,
          action: 'server_login_request',
          status: 'requested',
          targetKind: 'server_login',
          targetId: action.split('/')[1],
          summary: `Server login ${action.split('/')[1]}`,
        });
        if (action.startsWith('/start/')) {
          const purpose =
            action === '/start/claude-desktop'
              ? 'claude-desktop'
              : action === '/start/browser'
                ? 'browser'
                : action === '/start/x'
                  ? 'x'
                  : action === '/start/terminal'
                    ? 'terminal'
                    : action === '/start/claude-code'
                      ? 'claude-code'
                      : action === '/start/claude-code-token'
                        ? 'claude-code-token'
                        : 'claude';
          const session = await sessions.start(purpose);
          json(res, 200, { session, sessions: sessions.list() });
        } else {
          if (action.startsWith('/stop/')) {
            await sessions.stop(action.slice('/stop/'.length));
          } else if (action.startsWith('/extend/')) sessions.extend(action.slice('/extend/'.length));
          else await sessions.saveX(action.slice('/save-x/'.length));
          json(res, 200, { session: sessions.status(), sessions: sessions.list() });
        }
      } catch (error) {
        const message =
          error instanceof Error && /^login_[a-z_]+$/.test(error.message) ? error.message : 'login_failed';
        json(res, message === 'login_busy' ? 409 : 400, { error: message });
      }
      return true;
    },
    async upgrade(req, socket, head, context, stillAuthorized) {
      if (context.listener !== 'public') {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (pathname === `${terminalBase}/client/ws`) {
        const expected = new URL(req.url ?? '/', 'http://localhost').searchParams.get('identity');
        const state = await health();
        if (!stillAuthorized() || state.state !== 'running' || state.identity !== expected) {
          socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
          return;
        }
      }
      const match = viewer(pathname);
      const terminal = [`${terminalBase}/ws`, `${terminalBase}/client/ws`].includes(pathname)
        ? sessions.terminalStatus()
        : null;
      const id =
        terminal?.id ?? (match?.[2] === 'websockify' && sessions.get(match[1])?.purpose !== 'terminal' ? match[1] : '');
      const endpoint = sessions.endpoint(id);
      if (!endpoint) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      const upstream =
        'socketPath' in endpoint ? net.connect(endpoint.socketPath) : net.connect(endpoint.port, endpoint.host);
      sockets.add(socket);
      const timer = setInterval(() => {
        if (!stillAuthorized() || !sessions.endpoint(id)) socket.destroy();
      }, 10_000);
      timer.unref();
      socket.once('close', () => {
        clearInterval(timer);
        sockets.delete(socket);
        upstream.destroy();
      });
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      upstream.once('connect', () => {
        const lines = [
          `GET ${terminal ? `${terminalBase}/ws` : '/websockify'} HTTP/1.1`,
          `Host: ${req.headers.host ?? 'localhost'}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
        ];
        if (endpoint.authorization) lines.push(`Authorization: ${endpoint.authorization}`);
        for (const key of ['origin', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol']) {
          const value = req.headers[key];
          if (typeof value === 'string') lines.push(`${key}: ${value}`);
        }
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
    },
    closeStreams() {
      for (const socket of sockets) socket.destroy();
    },
  };
}
