import { randomBytes } from 'node:crypto';

export type LoginPurpose =
  'x' | 'claude' | 'terminal' | 'claude-code' | 'claude-code-token' | 'browser' | 'claude-desktop';
export const terminalBase = '/api/server-login/terminal';
export type LoginEndpoint =
  { socketPath: string; authorization?: never } | { host: '127.0.0.1'; port: number; authorization: string };
export interface LoginRuntime {
  endpoint: LoginEndpoint;
  saveX(): Promise<void>;
  account?(): Promise<string | null>;
  extend?(expiresAtMs: number): Promise<void>;
  stop(): Promise<void>;
  detach?(): void;
  exited: Promise<void>;
}
export interface LoginStatus {
  id: string;
  purpose: LoginPurpose;
  expiresAt: string | null;
  canExtend: boolean;
  account?: string;
  viewerUrl: string;
}
const MAX_LIFETIMES = 4;

type Session = {
  status: LoginStatus;
  runtime: LoginRuntime;
  timer?: NodeJS.Timeout;
  accountTimer?: NodeJS.Timeout;
  createdAt: number;
};
const ACCOUNT_POLL_MS = 3000;
const persistent = (purpose: LoginPurpose) =>
  purpose === 'terminal' || purpose === 'browser' || purpose === 'claude-desktop';

export class LoginSessions {
  private active: Session | null = null;
  private tools = new Map<LoginPurpose, Session>();
  private pending: Promise<LoginStatus> | null = null;
  private closing = new Set<Promise<void>>();
  private shutdown = false;
  private epoch = 0;
  private saving = false;

  constructor(
    private readonly launch: (purpose: LoginPurpose) => Promise<LoginRuntime>,
    private readonly lifetimeMs = 30 * 60_000,
  ) {}

  status(): LoginStatus | null {
    return (
      this.active?.status ??
      this.tools.get('browser')?.status ??
      this.terminalStatus() ??
      this.tools.get('claude-desktop')?.status ??
      null
    );
  }

  list(): LoginStatus[] {
    return [...this.tools.values(), ...(this.active ? [this.active] : [])].map((session) => session.status);
  }

  get(id: string): LoginStatus | null {
    return this.list().find((status) => status.id === id) ?? null;
  }

  terminalStatus(): LoginStatus | null {
    return this.tools.get('terminal')?.status ?? null;
  }

  async start(purpose: LoginPurpose): Promise<LoginStatus> {
    if (this.shutdown) throw new Error('login_unavailable');
    const existing = this.tools.get(purpose);
    if (existing) return existing.status;
    if (this.pending || (!persistent(purpose) && this.active) || this.closing.size) throw new Error('login_busy');
    this.pending = this.create(purpose);
    try {
      return await this.pending;
    } finally {
      this.pending = null;
    }
  }

  private async create(purpose: LoginPurpose): Promise<LoginStatus> {
    const epoch = this.epoch;
    const runtime = await this.launch(purpose);
    if (this.shutdown || epoch !== this.epoch) {
      if (this.shutdown && persistent(purpose)) runtime.detach?.();
      else await runtime.stop();
      throw new Error('login_unavailable');
    }
    const id = randomBytes(24).toString('hex');
    const createdAt = Date.now();
    const base = `/api/server-login/view/${id}/`;
    const status = {
      id,
      purpose,
      expiresAt: persistent(purpose) ? null : new Date(createdAt + this.lifetimeMs).toISOString(),
      canExtend: !persistent(purpose) && !!runtime.extend,
      viewerUrl:
        purpose === 'terminal'
          ? `${terminalBase}/`
          : `${base}vnc.html?autoconnect=true&reconnect=true&reconnect_delay=2000&resize=scale&path=${encodeURIComponent(`${base}websockify`)}`,
    };
    const timer = persistent(purpose)
      ? undefined
      : setTimeout(() => {
          void this.stop(status.id).catch(() => undefined);
        }, this.lifetimeMs);
    timer?.unref();
    if (persistent(purpose)) this.tools.set(purpose, { status, runtime, createdAt });
    else this.active = { status, runtime, timer, createdAt, accountTimer: this.watchAccount(status, runtime) };
    void runtime.exited.then(() => {
      if (this.active?.runtime === runtime) void this.stop(status.id).catch(() => undefined);
      if (this.tools.get(purpose)?.runtime === runtime) {
        this.tools.delete(purpose);
        runtime.detach?.();
      }
    });
    return status;
  }

  private watchAccount(status: LoginStatus, runtime: LoginRuntime): NodeJS.Timeout | undefined {
    if (!runtime.account) return undefined;
    let reading = false;
    const timer = setInterval(() => {
      if (reading) return;
      reading = true;
      void runtime.account!()
        .then(
          (account) => account,
          () => null,
        )
        .then((account) => {
          if (account) status.account = account;
          else delete status.account;
        })
        .finally(() => {
          reading = false;
        });
    }, ACCOUNT_POLL_MS);
    timer.unref();
    return timer;
  }

  endpoint(id: string): LoginEndpoint | null {
    if (this.active?.status.id === id) return this.active.runtime.endpoint;
    return [...this.tools.values()].find((session) => session.status.id === id)?.runtime.endpoint ?? null;
  }

  extend(id: string): LoginStatus {
    const session = this.active;
    if (!session || session.status.id !== id) throw new Error('login_not_found');
    const limit = session.createdAt + this.lifetimeMs * MAX_LIFETIMES;
    const current = Date.parse(session.status.expiresAt ?? '');
    if (!session.status.canExtend || !Number.isFinite(current) || current >= limit)
      throw new Error('login_extend_limit');
    const next = Math.min(current + this.lifetimeMs, limit);
    session.status.expiresAt = new Date(next).toISOString();
    session.status.canExtend = next < limit;
    clearTimeout(session.timer);
    session.timer = setTimeout(
      () => {
        void this.stop(id).catch(() => undefined);
      },
      Math.max(0, next - Date.now()),
    );
    session.timer.unref();
    void session.runtime.extend?.(next).catch(() => undefined);
    return session.status;
  }

  async saveX(id: string): Promise<void> {
    if (this.saving) throw new Error('login_busy');
    const session = this.active;
    if (!session || session.status.id !== id || session.status.purpose !== 'x') throw new Error('login_not_found');
    this.saving = true;
    try {
      await session.runtime.saveX();
      if (this.active === session) await this.stop(session.status.id);
    } finally {
      this.saving = false;
    }
  }

  stop(targetId?: string): Promise<void> {
    if (targetId && !this.get(targetId)) return Promise.reject(new Error('login_not_found'));
    if (!targetId && this.pending && !this.active) {
      this.epoch++;
      return this.pending.then(
        () => undefined,
        () => undefined,
      );
    }
    const id = targetId ?? this.status()?.id;
    const session =
      this.active?.status.id === id ? this.active : [...this.tools.values()].find((s) => s.status.id === id);
    if (session === this.active) this.active = null;
    else if (session) this.tools.delete(session.status.purpose);
    if (!session) return Promise.all(this.closing).then(() => undefined);
    clearTimeout(session.timer);
    clearInterval(session.accountTimer);
    const closing = session.runtime.stop().finally(() => {
      this.closing.delete(closing);
    });
    this.closing.add(closing);
    return closing;
  }

  async close(): Promise<void> {
    this.shutdown = true;
    await this.pending?.catch(() => undefined);
    if (this.active) await this.stop(this.active.status.id);
    for (const session of this.tools.values()) session.runtime.detach?.();
    this.tools.clear();
    await Promise.all(this.closing);
  }
}
