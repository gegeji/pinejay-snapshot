import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDiagnostic {
  range: LspRange;
  message: string;
  severity?: number;
  code?: string | number;
  source?: string;
}

interface RawLspMessage {
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string };
  method?: string;
  params?: { uri?: string; diagnostics?: LspDiagnostic[]; items?: unknown[]; [k: string]: unknown };
}

interface PullDiagnosticReport {
  kind?: 'full' | 'unchanged';
  items?: LspDiagnostic[];
}

export function drainLspFrames(buffered: Buffer): { messages: RawLspMessage[]; rest: Buffer } {
  const messages: RawLspMessage[] = [];
  let buf = buffered;
  for (;;) {
    const headerEnd = buf.indexOf('\r\n\r\n');
    if (headerEnd === -1) break;
    const header = buf.subarray(0, headerEnd).toString('utf8');
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) {
      buf = buf.subarray(headerEnd + 4);
      continue;
    }
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    if (buf.length < bodyStart + length) break;
    const body = buf.subarray(bodyStart, bodyStart + length).toString('utf8');
    buf = buf.subarray(bodyStart + length);
    try {
      messages.push(JSON.parse(body) as RawLspMessage);
    } catch {}
  }
  return { messages, rest: buf };
}

function encodeLspFrame(payload: unknown): string {
  const json = JSON.stringify(payload);
  return `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
}

export class LspClient {
  private buf: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly diagnosticsByUri = new Map<string, LspDiagnostic[]>();
  private readonly diagnosticWaiters = new Map<string, Array<() => void>>();
  private readonly fatalHandlers: Array<(e: Error) => void> = [];
  private fatalError: Error | null = null;
  private readonly proc: ChildProcessWithoutNullStreams;

  constructor(command: string, args: string[], cwd: string) {
    this.proc = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    this.proc.stderr.on('data', () => {});
    this.proc.on('error', (err) => this.fail(err));
    this.proc.on('exit', (code, signal) =>
      this.fail(new Error(`language server exited: code=${code} signal=${signal}`)),
    );
  }

  get isAlive(): boolean {
    return this.fatalError === null;
  }

  onFatal(handler: (err: Error) => void): void {
    this.fatalHandlers.push(handler);
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    const { messages, rest } = drainLspFrames(this.buf);
    this.buf = rest;
    for (const msg of messages) this.handleMessage(msg);
  }

  private handleMessage(msg: RawLspMessage): void {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      if (typeof msg.id !== 'number') return;
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message));
      else pending.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.method) {
      this.respondToServerRequest(msg);
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics' && typeof msg.params?.uri === 'string') {
      const uri = msg.params.uri;
      this.diagnosticsByUri.set(uri, msg.params.diagnostics ?? []);
      const waiters = this.diagnosticWaiters.get(uri);
      if (waiters) {
        this.diagnosticWaiters.delete(uri);
        for (const notify of waiters) notify();
      }
    }
  }

  private respondToServerRequest(msg: RawLspMessage): void {
    // The native TypeScript 7 server asks the client to register capabilities
    // immediately after initialize and waits for this response before serving
    // document diagnostics. This diagnostics-only client has no dynamic
    // capability to register, so JSON-RPC null is the protocol-correct ack.
    // workspace/configuration expects one entry per requested item; null means
    // "use the server default" and keeps future configuration probes unblocked.
    const result = msg.method === 'workspace/configuration' ? (msg.params?.items ?? []).map(() => null) : null;
    this.write({ jsonrpc: '2.0', id: msg.id, result });
  }

  private fail(err: Error): void {
    if (this.fatalError) return;
    this.fatalError = err;
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
    for (const handler of [...this.fatalHandlers]) handler(err);
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    if (this.fatalError) return Promise.reject(this.fatalError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`lsp request timeout: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.fatalError) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  private write(payload: unknown): void {
    try {
      this.proc.stdin.write(encodeLspFrame(payload));
    } catch {}
  }

  waitForNextDiagnostics(uri: string, timeoutMs: number): Promise<LspDiagnostic[] | null> {
    return new Promise((resolve) => {
      const waiters = this.diagnosticWaiters.get(uri) ?? [];
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onReady);
        if (idx !== -1) waiters.splice(idx, 1);
        resolve(null);
      }, timeoutMs);
      const onReady = (): void => {
        clearTimeout(timer);
        resolve(this.diagnosticsByUri.get(uri) ?? []);
      };
      waiters.push(onReady);
      this.diagnosticWaiters.set(uri, waiters);
    });
  }

  async pullDocumentDiagnostics(uri: string, timeoutMs: number): Promise<LspDiagnostic[] | null> {
    try {
      const report = await this.request<PullDiagnosticReport>(
        'textDocument/diagnostic',
        { textDocument: { uri } },
        timeoutMs,
      );
      const diagnostics = report.kind === 'unchanged' ? (this.diagnosticsByUri.get(uri) ?? []) : (report.items ?? []);
      this.diagnosticsByUri.set(uri, diagnostics);
      return diagnostics;
    } catch {
      return null;
    }
  }

  kill(): void {
    try {
      this.proc.kill('SIGTERM');
    } catch {}
  }
}
