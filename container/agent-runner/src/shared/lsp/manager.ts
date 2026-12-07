import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

import { LspClient, type LspDiagnostic } from './protocol.js';
import {
  languageForFile,
  languageIdForFile,
  resolveServerCommand,
  type LspDiagnosticsTransport,
  type LspLanguage,
} from './servers.js';

function log(msg: string): void {
  console.error(`[lsp-diagnostics] ${msg}`);
}

function diagnosticsEnabled(): boolean {
  return process.env.NANOCLAW_LSP_DIAGNOSTICS_ENABLED !== '0';
}

function budgetMs(): number {
  const raw = Number(process.env.NANOCLAW_LSP_DIAGNOSTICS_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 3000;
}

const MAX_DIAGNOSTICS_SHOWN = 8;
const MAX_MESSAGE_CHARS = 240;
const PENDING_EDIT_MAX_AGE_MS = 60_000;

const SEVERITY_LABEL: Record<number, string> = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };
const SURFACED_SEVERITIES = new Set([1, 2]);

function diagnosticKey(d: LspDiagnostic): string {
  return `${d.range.start.line}:${d.range.start.character}:${d.severity ?? ''}:${d.code ?? ''}:${d.message}`;
}

export function diffDiagnostics(baseline: LspDiagnostic[], current: LspDiagnostic[]): LspDiagnostic[] {
  const baselineKeys = new Set(baseline.map(diagnosticKey));
  return current.filter((d) => !baselineKeys.has(diagnosticKey(d)));
}

export function formatDiagnosticsReport(
  relPath: string,
  language: LspLanguage,
  diagnostics: LspDiagnostic[],
): string | null {
  const surfaced = diagnostics.filter((d) => d.severity === undefined || SURFACED_SEVERITIES.has(d.severity));
  if (surfaced.length === 0) return null;

  const label = language === 'typescript' ? 'TypeScript' : 'Python';
  const shown = surfaced.slice(0, MAX_DIAGNOSTICS_SHOWN);
  const lines = shown.map((d) => {
    const sev = SEVERITY_LABEL[d.severity ?? 1] ?? 'error';
    const code = d.code !== undefined ? ` [${d.code}]` : '';
    const firstLine = d.message.split('\n', 1)[0].trim();
    const msg = firstLine.length > MAX_MESSAGE_CHARS ? `${firstLine.slice(0, MAX_MESSAGE_CHARS)}…` : firstLine;
    return `${relPath}:${d.range.start.line + 1}:${d.range.start.character + 1} ${sev}${code} ${msg}`;
  });
  const overflow = surfaced.length > shown.length ? `\n… +${surfaced.length - shown.length} more` : '';
  return `New ${label} diagnostics introduced by this edit:\n${lines.join('\n')}${overflow}`;
}

interface PendingEdit {
  filePath: string;
  startedAt: number;
  baseline: Promise<LspDiagnostic[] | null>;
}

interface ActiveLspClient {
  client: LspClient;
  diagnosticsTransport: LspDiagnosticsTransport;
}

export class DiagnosticsManager {
  private readonly clients = new Map<string, Promise<ActiveLspClient | null>>();
  private readonly openDocs = new Map<string, number>();
  private readonly lastDiagnostics = new Map<string, LspDiagnostic[]>();
  private readonly lastSentContent = new Map<string, string>();
  private readonly pendingEdits = new Map<string, PendingEdit>();

  notePreEdit(toolUseId: string, filePath: string, cwd: string): void {
    if (!diagnosticsEnabled()) return;
    const language = languageForFile(filePath);
    if (!language) return;

    this.sweepStalePendingEdits();

    const baseline = this.computeBaseline(language, filePath, cwd).catch((err) => {
      log(`notePreEdit failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    this.pendingEdits.set(toolUseId, { filePath, startedAt: Date.now(), baseline });
  }

  async reportAfterEdit(toolUseId: string, filePath: string, cwd: string): Promise<string | null> {
    if (!diagnosticsEnabled()) return null;
    const language = languageForFile(filePath);
    if (!language) return null;

    const pending = this.pendingEdits.get(toolUseId);
    this.pendingEdits.delete(toolUseId);

    const budget = budgetMs();
    const t0 = Date.now();
    try {
      const absPath = path.resolve(cwd, filePath);
      const hasPreEditSnapshot = Boolean(pending && pending.filePath === filePath);
      const baselinePromise = hasPreEditSnapshot
        ? pending!.baseline
        : Promise.resolve(this.lastDiagnostics.get(absPath) ?? null);
      const resolvedBaseline =
        (await raceTimeout(baselinePromise, budget)) ?? this.lastDiagnostics.get(absPath) ?? null;
      if (resolvedBaseline === null && hasPreEditSnapshot) return null;
      const baseline = resolvedBaseline ?? [];

      const activeClient = await this.getClient(language, cwd);
      if (!activeClient) return null;

      const content = await fs.promises.readFile(absPath, 'utf8').catch(() => null);
      if (content === null) return null;

      const remaining = Math.max(300, budget - (Date.now() - t0));
      const current = await this.diagnoseContent(activeClient, language, absPath, content, remaining);
      if (current === null) return null;

      const delta = diffDiagnostics(baseline, current);
      return formatDiagnosticsReport(path.relative(cwd, absPath) || filePath, language, delta);
    } catch (err) {
      log(`reportAfterEdit failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private sweepStalePendingEdits(): void {
    const cutoff = Date.now() - PENDING_EDIT_MAX_AGE_MS;
    for (const [id, edit] of this.pendingEdits) {
      if (edit.startedAt < cutoff) this.pendingEdits.delete(id);
    }
  }

  private async computeBaseline(language: LspLanguage, filePath: string, cwd: string): Promise<LspDiagnostic[] | null> {
    const absPath = path.resolve(cwd, filePath);
    const content = await fs.promises.readFile(absPath, 'utf8').catch(() => null);
    if (content === null) return [];

    const activeClient = await this.getClient(language, cwd);
    if (!activeClient) return null;
    return this.diagnoseContent(activeClient, language, absPath, content, budgetMs());
  }

  private async getClient(language: LspLanguage, cwd: string): Promise<ActiveLspClient | null> {
    const key = `${language}:${cwd}`;
    const existing = this.clients.get(key);
    if (existing) {
      const activeClient = await existing;
      if (activeClient && activeClient.client.isAlive) return activeClient;
      this.clients.delete(key);
    }
    const spawned = this.spawnAndInitialize(language, cwd);
    this.clients.set(key, spawned);
    return spawned;
  }

  private async spawnAndInitialize(language: LspLanguage, cwd: string): Promise<ActiveLspClient | null> {
    const resolved = resolveServerCommand(language, import.meta.dir);
    if (!resolved) {
      log(`${language} language server package not available — diagnostics disabled for this language`);
      return null;
    }
    let client: LspClient;
    try {
      client = new LspClient(resolved.command, resolved.args, cwd);
    } catch (err) {
      log(`failed to spawn ${language} server: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    client.onFatal((err) => log(`${language} server fatal: ${err.message}`));
    try {
      const rootUri = pathToFileURL(cwd).href;
      await client.request(
        'initialize',
        {
          processId: process.pid,
          rootUri,
          capabilities: {
            textDocument: {
              publishDiagnostics: { relatedInformation: true },
              diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
            },
          },
          workspaceFolders: [{ uri: rootUri, name: path.basename(cwd) }],
        },
        budgetMs(),
      );
      client.notify('initialized', {});
      return { client, diagnosticsTransport: resolved.diagnosticsTransport };
    } catch (err) {
      log(`failed to initialize ${language} server: ${err instanceof Error ? err.message : String(err)}`);
      client.kill();
      return null;
    }
  }

  private async diagnoseContent(
    activeClient: ActiveLspClient,
    language: LspLanguage,
    absPath: string,
    content: string,
    timeoutMs: number,
  ): Promise<LspDiagnostic[] | null> {
    const { client } = activeClient;
    const uri = pathToFileURL(absPath).href;
    if (this.lastSentContent.get(uri) === content) {
      return this.lastDiagnostics.get(absPath) ?? [];
    }
    const nextVersion = this.openDocs.get(uri);
    const pushWaitPromise =
      activeClient.diagnosticsTransport === 'push' ? client.waitForNextDiagnostics(uri, timeoutMs) : null;
    if (nextVersion === undefined) {
      client.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: languageIdForFile(absPath), version: 1, text: content },
      });
      this.openDocs.set(uri, 2);
    } else {
      client.notify('textDocument/didChange', {
        textDocument: { uri, version: nextVersion },
        contentChanges: [{ text: content }],
      });
      this.openDocs.set(uri, nextVersion + 1);
    }
    const result =
      activeClient.diagnosticsTransport === 'pull'
        ? await client.pullDocumentDiagnostics(uri, timeoutMs)
        : await pushWaitPromise!;
    if (result !== null) {
      this.lastSentContent.set(uri, content);
      this.lastDiagnostics.set(absPath, result);
    }
    return result;
  }
}

function raceTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

let singleton: DiagnosticsManager | null = null;

export function getDiagnosticsManager(): DiagnosticsManager {
  if (!singleton) singleton = new DiagnosticsManager();
  return singleton;
}
