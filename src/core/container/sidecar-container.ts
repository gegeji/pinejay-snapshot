import { execFile, spawn } from 'node:child_process';

import { CONTAINER_IMAGE } from '../../shared/config.js';
import type { VolumeMount } from '../../shared/providers/provider-container-registry.js';
import { containerInstallLabel, createOwnedContainerName } from './container-ownership.js';
import { containerOwnershipInstallId } from './container-runner.js';
import { CONTAINER_RUNTIME_BIN, hostUserArgs, readonlyMountArgs, writableMountArgs } from './container-runtime.js';

export interface SidecarSpec {
  readonly entrypoint: string;
  readonly args: readonly string[];
  readonly mounts: readonly VolumeMount[];
  readonly env: Readonly<Record<string, string>>;
}

export interface SidecarLimits {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export interface SidecarResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

export interface SidecarProcess {
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(signal: NodeJS.Signals): void;
  once(event: 'close', listener: (code: number | null) => void): void;
  once(event: 'error', listener: (error: Error) => void): void;
}

export interface SidecarRuntime {
  readonly bin: string;
  readonly image: string;
  installId(): string;
  spawn(bin: string, args: readonly string[]): SidecarProcess;
  remove(name: string): Promise<void>;
}

export function buildSidecarContainerArgs(
  spec: SidecarSpec,
  name: string,
  installId: string,
  image: string,
  userArgs: readonly string[] = hostUserArgs(),
): string[] {
  const args = ['run', '--rm', '--name', name, '--label', containerInstallLabel(installId), ...userArgs];
  for (const [key, value] of Object.entries(spec.env)) args.push('-e', `${key}=${value}`);
  for (const mount of spec.mounts) {
    args.push(
      ...(mount.readonly
        ? readonlyMountArgs(mount.hostPath, mount.containerPath)
        : writableMountArgs(mount.hostPath, mount.containerPath)),
    );
  }
  args.push('--entrypoint', spec.entrypoint, image, ...spec.args);
  return args;
}

function defaultRuntime(): SidecarRuntime {
  return {
    bin: CONTAINER_RUNTIME_BIN,
    image: CONTAINER_IMAGE,
    installId: containerOwnershipInstallId,
    spawn: (bin, args) => spawn(bin, [...args], { stdio: ['ignore', 'pipe', 'pipe'] }),
    remove: (name) =>
      new Promise((resolve) => {
        const args = CONTAINER_RUNTIME_BIN === 'container' ? ['delete', '--force', name] : ['rm', '-f', name];
        execFile(CONTAINER_RUNTIME_BIN, args, { timeout: 10_000, killSignal: 'SIGKILL' }, () => resolve());
      }),
  };
}

function collect(stream: NodeJS.ReadableStream, maxBytes: number, onTruncate: () => void): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('data', (chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (size >= maxBytes) {
      onTruncate();
      return;
    }
    const kept = buffer.subarray(0, maxBytes - size);
    if (kept.length < buffer.length) onTruncate();
    chunks.push(kept);
    size += kept.length;
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

export function runSidecarContainer(
  spec: SidecarSpec,
  limits: SidecarLimits,
  runtime: SidecarRuntime = defaultRuntime(),
): Promise<SidecarResult> {
  const installId = runtime.installId();
  const name = createOwnedContainerName(installId);
  const args = buildSidecarContainerArgs(spec, name, installId, runtime.image);
  return new Promise((resolve) => {
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const child = runtime.spawn(runtime.bin, args);
    const stdout = collect(child.stdout, limits.maxOutputBytes, () => (truncated = true));
    const stderr = collect(child.stderr, limits.maxOutputBytes, () => undefined);
    const finish = (exitCode: number | null, extraError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const err = stderr();
      const result: SidecarResult = {
        exitCode,
        stdout: stdout(),
        stderr: extraError ? `${err}${err ? '\n' : ''}${extraError}` : err,
        timedOut,
        truncated,
      };
      if (!timedOut) return resolve(result);
      runtime.remove(name).then(
        () => resolve(result),
        () => resolve(result),
      );
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, limits.timeoutMs);
    child.once('error', (error) => finish(null, error.message));
    child.once('close', (code) => finish(code));
  });
}
