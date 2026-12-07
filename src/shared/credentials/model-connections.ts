import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

import { loadOutletRegistry, outletCredentialPool, type ApiOutlet, type OutletRegistry } from '../db/api-routing.js';
import { parseEnvContent } from '../env.js';
import { buildCredentialRuntimeEnv } from './credential-provider-env.js';

const SUBSCRIPTION_OUTLET_IDS = new Set(['claude-oauth', 'codex-oauth']);

export interface ConnectionSnapshot {
  registry: OutletRegistry;
  env: NodeJS.ProcessEnv;
  loadedAt: string;
}

export interface ApiConnectionInput {
  id: string;
  runtime?: 'claude' | 'codex';
  baseUrl?: string;
  apiKey?: string;
}

export class ModelConnections {
  private current!: ConnectionSnapshot;
  private fileEntries: Record<string, string> = {};

  constructor(
    private readonly options: {
      db: Database.Database;
      credentialFile: string;
      stateRoot: string;
      baseEnv: NodeJS.ProcessEnv;
      onChange: (registry: OutletRegistry) => void;
    },
  ) {
    this.reload();
  }

  snapshot = (): ConnectionSnapshot => this.current;

  private readCredentials(): string {
    try {
      return fs.readFileSync(this.options.credentialFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  }

  private build(content: string): ConnectionSnapshot {
    const registry = loadOutletRegistry(this.options.db);
    return {
      registry,
      env: buildCredentialRuntimeEnv(this.options.baseEnv, content, registry),
      loadedAt: new Date().toISOString(),
    };
  }

  private activate(snapshot: ConnectionSnapshot, content: string): void {
    this.fileEntries = parseEnvContent(content);
    this.current = snapshot;
    this.options.onChange(snapshot.registry);
  }

  reload(): Record<string, unknown> {
    const content = this.readCredentials();
    this.activate(this.build(content), content);
    return this.list();
  }

  saveClaudeOAuth(token: string): void {
    const variable = 'CLAUDE_CODE_OAUTH_TOKEN';
    if (!/^sk-ant-oat01-[A-Za-z0-9_-]{40,256}$/.test(token)) throw new Error('login_token_invalid');
    if (this.options.baseEnv[variable]) throw new Error('login_token_env_override');
    const before = this.readCredentials();
    const content = before
      .split('\n')
      .filter((line) => line.split('=', 1)[0].trim() !== variable)
      .join('\n');
    const next = `${content}${content && !content.endsWith('\n') ? '\n' : ''}${variable}=${token}\n`;
    const snapshot = this.build(next);
    const outlet = snapshot.registry.outlets.get('claude-oauth');
    if (!outlet || outlet.authEnvVar !== variable || snapshot.env[variable] !== token)
      throw new Error('login_token_outlet_missing');
    this.writeCredentials(next);
    this.activate(snapshot, next);
  }

  private credentials(outlet: ApiOutlet): Array<{ variable: string; configured: boolean; source: string }> {
    return outletCredentialPool(outlet).map((variable) => ({
      variable,
      configured: Boolean(this.current.env[variable]),
      source: this.options.baseEnv[variable]
        ? 'host-environment'
        : this.fileEntries[variable]
          ? this.options.credentialFile
          : this.current.env[variable]
            ? 'legacy-key-alias'
            : 'missing',
    }));
  }

  private present(outlet: ApiOutlet): Record<string, unknown> {
    const credentials = this.credentials(outlet);
    return {
      id: outlet.id,
      runtime: outlet.protocolFamily === 'anthropic' ? 'claude' : outlet.protocolFamily === 'openai' ? 'codex' : null,
      base_url: outlet.upstream,
      protocol: outlet.protocolFamily,
      credential_configured: credentials.some((c) => c.configured),
      credentials,
      fallback_service: outlet.fallbackOutletId,
    };
  }

  list(): Record<string, unknown> {
    return {
      loaded_at: this.current.loadedAt,
      credential_file: this.options.credentialFile,
      services: [...this.current.registry.outlets.values()].map((outlet) => this.present(outlet)),
    };
  }

  describe(runtime: string, mode: 'oauth' | 'api-key', service?: string): Record<string, unknown> {
    const common = { type: `${runtime}-${mode === 'api-key' ? 'api' : 'oauth'}`, loaded_at: this.current.loadedAt };
    if (runtime === 'codex' && mode === 'oauth') {
      const authFile = path.join(this.options.stateRoot, 'codex-auth', 'auth.json');
      let configured = false;
      try {
        const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
        configured = !auth.OPENAI_API_KEY && Boolean(auth.tokens?.access_token);
      } catch {}
      return {
        ...common,
        service: 'chatgpt',
        base_url: 'https://chatgpt.com',
        credential_configured: configured,
        credential_source: authFile,
        via: 'host-credential-proxy',
      };
    }
    const id = mode === 'oauth' && runtime === 'claude' ? 'claude-oauth' : service;
    const outlet = id ? this.current.registry.outlets.get(id) : undefined;
    if (!outlet)
      return { ...common, service: id ?? null, credential_configured: false, error: 'service-not-configured' };
    const family = runtime === 'claude' ? 'anthropic' : runtime === 'codex' ? 'openai' : null;
    if (outlet.protocolFamily !== family)
      return { ...common, service: id, credential_configured: false, error: 'protocol-mismatch' };
    return { ...common, ...this.present(outlet), service: id, via: 'host-credential-proxy' };
  }

  configure(input: ApiConnectionInput): Record<string, unknown> {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(input.id) || SUBSCRIPTION_OUTLET_IDS.has(input.id)) {
      throw new Error('Use an API service id; claude-oauth and codex-oauth are reserved for subscription login');
    }
    const existing = this.current.registry.outlets.get(input.id);
    const family =
      input.runtime === 'claude' ? 'anthropic' : input.runtime === 'codex' ? 'openai' : existing?.protocolFamily;
    if (family !== 'anthropic' && family !== 'openai') throw new Error('Specify runtime claude or codex');
    if (existing && existing.protocolFamily !== family) throw new Error('Create a new service id to change protocol');
    const rawUrl = input.baseUrl ?? existing?.upstream;
    let url: URL;
    try {
      url = new URL(rawUrl ?? '');
    } catch {
      throw new Error('A valid base URL is required');
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Base URL must be HTTP(S), without credentials, query or fragment');
    }
    if (input.apiKey !== undefined && (!input.apiKey.trim() || /[\r\n\0]/.test(input.apiKey))) {
      throw new Error('API key must be a nonempty single line');
    }
    if (!existing && input.apiKey === undefined) throw new Error('A new service requires --key-file');

    const variable =
      input.apiKey === undefined && existing
        ? existing.authEnvVar
        : `NANOCLAW_API_${Buffer.from(input.id).toString('hex').toUpperCase()}_KEY`;
    if (input.apiKey !== undefined && this.options.baseEnv[variable]) {
      throw new Error(
        'This service credential is overridden by the Host environment; remove that override before saving',
      );
    }
    const before = this.readCredentials();
    let content = before;
    if (input.apiKey !== undefined) {
      content = before
        .split('\n')
        .filter((line) => line.split('=', 1)[0].trim() !== variable)
        .join('\n');
      content += `${content.endsWith('\n') || !content ? '' : '\n'}${variable}=${input.apiKey.trim()}\n`;
    }
    let snapshot!: ConnectionSnapshot;
    let wroteFile = false;
    const hadFile = fs.existsSync(this.options.credentialFile);
    try {
      this.options.db.transaction(() => {
        this.options.db
          .prepare(
            `INSERT INTO api_outlets
          (id, name, upstream, auth_env_var, protocol_family, upstream_auth, created_at)
          VALUES (?, ?, ?, ?, ?, 'protocol-default', ?)
          ON CONFLICT(id) DO UPDATE SET upstream=excluded.upstream, auth_env_var=excluded.auth_env_var`,
          )
          .run(input.id, input.id, url.toString().replace(/\/$/, ''), variable, family, new Date().toISOString());
        snapshot = this.build(content);
        if (input.apiKey !== undefined) {
          this.writeCredentials(content);
          wroteFile = true;
        }
      })();
    } catch (error) {
      if (wroteFile) {
        if (hadFile) this.writeCredentials(before);
        else fs.unlinkSync(this.options.credentialFile);
      }
      throw error;
    }
    this.activate(snapshot, content);
    return { ...this.present(snapshot.registry.outlets.get(input.id)!), loaded_at: snapshot.loadedAt, applied: true };
  }

  private writeCredentials(content: string): void {
    const file = this.options.credentialFile;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(temporary, content, { mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
}

let active: ModelConnections | undefined;
export function setModelConnections(connections: ModelConnections): void {
  active = connections;
}
export function getModelConnections(): ModelConnections {
  if (!active) throw new Error('Model connections are not initialized by the Host');
  return active;
}

export function saveClaudeLoginToken(token: string): void {
  getModelConnections().saveClaudeOAuth(token);
}
