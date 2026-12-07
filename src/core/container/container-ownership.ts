import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

import { hostRuntimeEventsPendingDir, queueRuntimeEventFile } from '../../shared/db/runtime-events.js';
import { isCanonicalInstallId } from '../../shared/installation/install-id.js';
import {
  CONTAINER_RUNTIME_BIN,
  deleteRuntimeContainer,
  forceKillBackingRuntime,
  isContainerNotFoundError,
  killRuntimeContainer,
  listBackingRuntimePids,
  listCreationWrapperPids,
  listRuntimeContainerNamesForInstall,
  stopContainer,
} from './container-runtime.js';

export const CONTAINER_INSTALL_LABEL_KEY = 'nanoclaw-install';
export const STARTED_CONTAINER_LEDGER_FORMAT_VERSION = 2;

const CONTAINER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const LEGACY_OPERATION_ID = 'legacy-v1-unknown';

export type ContainerCreationState = 'reserved' | 'not-started' | 'wrapper-completed' | 'wrapper-interrupted';
export type ContainerCreationRuntime = 'apple-container' | 'docker';

export interface ContainerCreationRecord {
  containerName: string;
  operationId: string;
  receiptPath: string;
  runtime: ContainerCreationRuntime;
  reservedAtMs: number;
  updatedAtMs: number;
  state: ContainerCreationState;
  creationConfirmedAtMs?: number;
  confirmationProof?: 'cidfile-name' | 'cidfile-id' | 'runtime-list';
  creationReceiptValue?: string;
  exitCode?: number;
  signal?: string;
}

export interface ContainerCreationToken {
  containerName: string;
  operationId: string;
  receiptPath: string;
  runtime: ContainerCreationRuntime;
}

export interface StartedContainerLedger {
  formatVersion: 2;
  installId: string;
  creations: ContainerCreationRecord[];
}

export interface ContainerOwnershipOperations {
  runtimeBin: string;
  listRuntimeContainerNames(installId: string): string[];
  stopContainer(name: string): void;
  killRuntimeContainer(name: string): void;
  deleteRuntimeContainer(name: string): void;
  forceKillBackingRuntime(name: string): boolean;
  listBackingRuntimePids(name: string): number[];
  listCreationWrapperPids(name: string): number[];
}

export interface ContainerOwnershipSnapshot {
  runtimeContainers: string[];
  ledgerContainers: string[];
  backingContainers: string[];
  remaining: string[];
  discoveryErrors: string[];
}

export interface ContainerCleanupFailure {
  containerName: string;
  errors: string[];
}

export interface ContainerCleanupResult {
  attempted: string[];
  stopped: string[];
  failed: ContainerCleanupFailure[];
  remaining: string[];
  discoveryErrors: string[];
}

export interface ContainerOwnershipOptions {
  installId: string;
  ledgerPath: string;
  operations?: ContainerOwnershipOperations;
}

export interface ContainerCreationClearResult {
  containerName: string;
  cleared: boolean;
  record: ContainerCreationRecord | null;
  errors: string[];
  eventError?: string;
}

export const CONFIRM_ABSENT_FLAG = '--confirm-absent';

export function confirmAbsentCommand(containerName: string): string {
  return `node dist/host-runtime/control-cli.js cleanup-orphans ${CONFIRM_ABSENT_FLAG} ${containerName}`;
}

export interface ContainerCreationReconcileResult {
  containerName: string;
  removed: boolean;
  state: ContainerCreationState | 'missing';
  runtimePresent: boolean;
  backingPresent: boolean;
  errors: string[];
}

function assertInstallId(installId: string): void {
  if (!isCanonicalInstallId(installId)) {
    throw new Error(`installId must be a canonical lowercase UUID: ${installId}`);
  }
}

function assertContainerName(name: string): void {
  if (!CONTAINER_NAME_PATTERN.test(name)) throw new Error(`Invalid container name in ownership ledger: ${name}`);
}

function assertFiniteTimestamp(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Started-container ledger ${field} must be a non-negative finite number`);
  }
}

function creationRuntimeForBinary(runtimeBin: string): ContainerCreationRuntime {
  if (runtimeBin === 'container') return 'apple-container';
  if (runtimeBin === 'docker') return 'docker';
  throw new Error(`Unsupported container runtime for creation receipt: ${runtimeBin}`);
}

function receiptProofForRuntime(
  runtime: ContainerCreationRuntime,
  containerName: string,
  content: string,
): 'cidfile-name' | 'cidfile-id' | null {
  if (runtime === 'apple-container') return content === containerName ? 'cidfile-name' : null;
  return /^[a-f0-9]{64}$/.test(content) ? 'cidfile-id' : null;
}

export function containerNamePrefix(installId: string): string {
  assertInstallId(installId);
  return `nc-${installId}-`;
}

export function createOwnedContainerName(installId: string): string {
  return `${containerNamePrefix(installId)}${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
}

export function containerCreationReceiptPath(ledgerPath: string, containerName: string): string {
  assertContainerName(containerName);
  return path.join(path.dirname(ledgerPath), 'container-creation-receipts', `${containerName}.cid`);
}

function assertLedgerContainerName(installId: string, name: string): void {
  assertContainerName(name);
  if (!name.startsWith(containerNamePrefix(installId))) {
    throw new Error(`Container name does not belong to installation ${installId}: ${name}`);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function defaultOperations(): ContainerOwnershipOperations {
  return {
    runtimeBin: CONTAINER_RUNTIME_BIN,
    listRuntimeContainerNames: (installId) => listRuntimeContainerNamesForInstall(installId),
    stopContainer,
    killRuntimeContainer,
    deleteRuntimeContainer,
    forceKillBackingRuntime,
    listBackingRuntimePids,
    listCreationWrapperPids,
  };
}

export function containerInstallLabel(installId: string): string {
  assertInstallId(installId);
  return `${CONTAINER_INSTALL_LABEL_KEY}=${installId}`;
}

function emptyLedger(installId: string): StartedContainerLedger {
  return {
    formatVersion: STARTED_CONTAINER_LEDGER_FORMAT_VERSION,
    installId,
    creations: [],
  };
}

function normalizeCreationRecord(installId: string, ledgerPath: string, value: unknown): ContainerCreationRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Started-container ledger creation must be a JSON object');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.containerName !== 'string') {
    throw new Error('Started-container ledger creation containerName must be a string');
  }
  assertLedgerContainerName(installId, record.containerName);
  if (typeof record.operationId !== 'string' || record.operationId.length === 0) {
    throw new Error('Started-container ledger creation operationId must be a non-empty string');
  }
  const expectedReceiptPath = containerCreationReceiptPath(ledgerPath, record.containerName);
  if (record.receiptPath !== expectedReceiptPath) {
    throw new Error(`Started-container ledger receiptPath does not match ${expectedReceiptPath}`);
  }
  if (record.runtime !== 'apple-container' && record.runtime !== 'docker') {
    throw new Error(`Started-container ledger has invalid creation runtime: ${String(record.runtime)}`);
  }
  assertFiniteTimestamp(record.reservedAtMs, 'reservedAtMs');
  assertFiniteTimestamp(record.updatedAtMs, 'updatedAtMs');
  if (record.updatedAtMs < record.reservedAtMs) {
    throw new Error('Started-container ledger updatedAtMs must not precede reservedAtMs');
  }
  const states: ContainerCreationState[] = ['reserved', 'not-started', 'wrapper-completed', 'wrapper-interrupted'];
  if (!states.includes(record.state as ContainerCreationState)) {
    throw new Error(`Started-container ledger has invalid creation state: ${String(record.state)}`);
  }
  if (record.creationConfirmedAtMs !== undefined) {
    assertFiniteTimestamp(record.creationConfirmedAtMs, 'creationConfirmedAtMs');
    if (
      record.confirmationProof !== 'cidfile-name' &&
      record.confirmationProof !== 'cidfile-id' &&
      record.confirmationProof !== 'runtime-list'
    ) {
      throw new Error('A confirmed creation must identify cidfile-name, cidfile-id, or runtime-list proof');
    }
  } else if (record.confirmationProof !== undefined) {
    throw new Error('A creation confirmation proof requires creationConfirmedAtMs');
  }
  if (record.creationReceiptValue !== undefined) {
    if (typeof record.creationReceiptValue !== 'string' || record.creationReceiptValue.length === 0) {
      throw new Error('Started-container ledger creationReceiptValue must be a non-empty string');
    }
    const expectedProof = receiptProofForRuntime(record.runtime, record.containerName, record.creationReceiptValue);
    if (expectedProof === null || record.confirmationProof !== expectedProof) {
      throw new Error('Started-container ledger receipt proof does not match its runtime and exact receipt value');
    }
  } else if (record.confirmationProof === 'cidfile-name' || record.confirmationProof === 'cidfile-id') {
    throw new Error('A cidfile confirmation must retain its exact receipt value');
  }
  if (record.exitCode !== undefined && (!Number.isInteger(record.exitCode) || (record.exitCode as number) < 0)) {
    throw new Error('Started-container ledger exitCode must be a non-negative integer');
  }
  if (record.signal !== undefined && (typeof record.signal !== 'string' || record.signal.length === 0)) {
    throw new Error('Started-container ledger signal must be a non-empty string');
  }
  const state = record.state as ContainerCreationState;
  if (state === 'not-started' && record.creationConfirmedAtMs !== undefined) {
    throw new Error('A not-started creation cannot have a runtime observation');
  }
  if (state === 'wrapper-completed' && record.exitCode === undefined) {
    throw new Error('A completed wrapper record must carry its exit code');
  }
  if (state === 'wrapper-interrupted' && record.exitCode === undefined && record.signal === undefined) {
    throw new Error('An interrupted wrapper record must carry an exit code or signal');
  }
  return {
    containerName: record.containerName,
    operationId: record.operationId,
    receiptPath: record.receiptPath,
    runtime: record.runtime,
    reservedAtMs: record.reservedAtMs,
    updatedAtMs: record.updatedAtMs,
    state,
    ...(record.creationConfirmedAtMs === undefined ? {} : { creationConfirmedAtMs: record.creationConfirmedAtMs }),
    ...(record.confirmationProof === undefined
      ? {}
      : {
          confirmationProof: record.confirmationProof as 'cidfile-name' | 'cidfile-id' | 'runtime-list',
        }),
    ...(record.creationReceiptValue === undefined
      ? {}
      : { creationReceiptValue: record.creationReceiptValue as string }),
    ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode as number }),
    ...(record.signal === undefined ? {} : { signal: record.signal as string }),
  };
}

export function readStartedContainerLedger(installId: string, ledgerPath: string): StartedContainerLedger {
  assertInstallId(installId);
  let raw: string;
  try {
    raw = fs.readFileSync(ledgerPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyLedger(installId);
    throw new Error(`Cannot read started-container ledger ${ledgerPath}: ${errorMessage(err)}`, { cause: err });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Started-container ledger is not valid JSON: ${errorMessage(err)}`, { cause: err });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Started-container ledger must be a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  if (record.installId !== installId) {
    throw new Error(`Started-container ledger installId does not match ${installId}`);
  }

  if (record.formatVersion === 1) {
    if (!Array.isArray(record.containerNames) || !record.containerNames.every((name) => typeof name === 'string')) {
      throw new Error('Started-container v1 ledger containerNames must be an array of strings');
    }
    const names = record.containerNames as string[];
    for (const name of names) assertLedgerContainerName(installId, name);
    if (new Set(names).size !== names.length) {
      throw new Error('Started-container ledger containerNames must not contain duplicates');
    }
    return {
      formatVersion: STARTED_CONTAINER_LEDGER_FORMAT_VERSION,
      installId,
      creations: [...names].sort().map((containerName) => ({
        containerName,
        operationId: LEGACY_OPERATION_ID,
        receiptPath: containerCreationReceiptPath(ledgerPath, containerName),
        runtime: creationRuntimeForBinary(CONTAINER_RUNTIME_BIN),
        reservedAtMs: 0,
        updatedAtMs: 0,
        state: 'reserved' as const,
      })),
    };
  }

  if (record.formatVersion !== STARTED_CONTAINER_LEDGER_FORMAT_VERSION) {
    throw new Error(`Unsupported started-container ledger formatVersion: ${String(record.formatVersion)}`);
  }
  if (!Array.isArray(record.creations)) {
    throw new Error('Started-container ledger creations must be an array');
  }
  const creations = record.creations.map((value) => normalizeCreationRecord(installId, ledgerPath, value));
  const names = creations.map((creation) => creation.containerName);
  if (new Set(names).size !== names.length) {
    throw new Error('Started-container ledger must not contain duplicate container names');
  }
  return {
    formatVersion: STARTED_CONTAINER_LEDGER_FORMAT_VERSION,
    installId,
    creations: creations.sort((a, b) => a.containerName.localeCompare(b.containerName)),
  };
}

function writeStartedContainerLedger(ledgerPath: string, ledger: StartedContainerLedger): void {
  const directory = path.dirname(ledgerPath);
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = path.join(directory, `.${path.basename(ledgerPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(ledger)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tempPath, ledgerPath);
  } catch (err) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
    throw err;
  }
}

function writeUpdatedCreation(
  installId: string,
  ledgerPath: string,
  token: ContainerCreationToken,
  update: (record: ContainerCreationRecord) => ContainerCreationRecord,
): ContainerCreationRecord {
  const ledger = readStartedContainerLedger(installId, ledgerPath);
  const index = ledger.creations.findIndex(
    (record) => record.containerName === token.containerName && record.operationId === token.operationId,
  );
  if (index < 0) {
    throw new Error(
      `Container creation record no longer matches operation ${token.operationId} for ${token.containerName}`,
    );
  }
  const next = update(ledger.creations[index]);
  const creations = [...ledger.creations];
  creations[index] = next;
  writeStartedContainerLedger(ledgerPath, { ...ledger, creations });
  return next;
}

export function recordContainerBeforeSpawn(
  installId: string,
  ledgerPath: string,
  containerName: string,
  runtimeBin = CONTAINER_RUNTIME_BIN,
): ContainerCreationToken {
  assertInstallId(installId);
  assertLedgerContainerName(installId, containerName);
  const ledger = readStartedContainerLedger(installId, ledgerPath);
  if (ledger.creations.some((record) => record.containerName === containerName)) {
    throw new Error(`Container creation name is already reserved: ${containerName}`);
  }
  const now = Date.now();
  const receiptPath = containerCreationReceiptPath(ledgerPath, containerName);
  const receiptDirectory = path.dirname(receiptPath);
  try {
    const receiptDirectoryStat = fs.lstatSync(receiptDirectory);
    if (!receiptDirectoryStat.isDirectory() || receiptDirectoryStat.isSymbolicLink()) {
      throw new Error(`Container creation receipt directory is not a real directory: ${receiptDirectory}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    fs.mkdirSync(receiptDirectory, { recursive: true, mode: 0o700 });
    const receiptDirectoryStat = fs.lstatSync(receiptDirectory);
    if (!receiptDirectoryStat.isDirectory() || receiptDirectoryStat.isSymbolicLink()) {
      throw new Error(`Container creation receipt directory is not a real directory: ${receiptDirectory}`, {
        cause: err,
      });
    }
  }
  fs.chmodSync(receiptDirectory, 0o700);
  if (fs.existsSync(receiptPath)) throw new Error(`Container creation receipt already exists: ${receiptPath}`);
  const token = {
    containerName,
    operationId: randomUUID(),
    receiptPath,
    runtime: creationRuntimeForBinary(runtimeBin),
  };
  writeStartedContainerLedger(ledgerPath, {
    ...ledger,
    creations: [
      ...ledger.creations,
      {
        ...token,
        reservedAtMs: now,
        updatedAtMs: now,
        state: 'reserved' as const,
      },
    ].sort((a, b) => a.containerName.localeCompare(b.containerName)),
  });
  return token;
}

export function recordContainerSpawnNotStarted(
  installId: string,
  ledgerPath: string,
  token: ContainerCreationToken,
): void {
  writeUpdatedCreation(installId, ledgerPath, token, (record) => {
    if (record.creationConfirmedAtMs !== undefined || fs.existsSync(record.receiptPath)) {
      throw new Error(`Cannot mark observed container creation not-started: ${record.containerName}`);
    }
    return { ...record, state: 'not-started', updatedAtMs: Date.now() };
  });
}

export function recordContainerRuntimeObserved(
  installId: string,
  ledgerPath: string,
  token: ContainerCreationToken,
  proof: 'cidfile-name' | 'cidfile-id' | 'runtime-list' = 'runtime-list',
  receiptValue?: string,
): void {
  writeUpdatedCreation(installId, ledgerPath, token, (record) => {
    if (record.state === 'not-started') {
      throw new Error(`Runtime object appeared for a creation recorded not-started: ${record.containerName}`);
    }
    if (record.creationConfirmedAtMs !== undefined) return record;
    const now = Date.now();
    return {
      ...record,
      creationConfirmedAtMs: now,
      confirmationProof: proof,
      ...(receiptValue === undefined ? {} : { creationReceiptValue: receiptValue }),
      updatedAtMs: now,
    };
  });
}

export function recordContainerWrapperFinished(
  installId: string,
  ledgerPath: string,
  token: ContainerCreationToken,
  result: { code: number | null; signal: NodeJS.Signals | null },
): void {
  writeUpdatedCreation(installId, ledgerPath, token, (record) => {
    const now = Date.now();
    if (result.signal === null && result.code !== null && Number.isInteger(result.code) && result.code >= 0) {
      return {
        ...record,
        state: 'wrapper-completed',
        exitCode: result.code,
        signal: undefined,
        updatedAtMs: now,
      };
    }
    return {
      ...record,
      state: 'wrapper-interrupted',
      ...(result.code === null ? {} : { exitCode: result.code }),
      ...(result.signal === null ? {} : { signal: result.signal }),
      updatedAtMs: now,
    };
  });
}

/**
 * Docker reserves exit code 125 for `docker run` itself failing, which means
 * the daemon never created a container; 126 and 127 mean the container was
 * created and only its command could not run. Measured on docker 29.1.3: a
 * missing image exits 125, writes no cidfile, and leaves no container in
 * `docker ps -a`; the same run against an existing image with a missing command
 * exits 127, writes the cidfile, and leaves a Created container. So a completed
 * docker wrapper with exit 125 is positive proof that creation did not happen,
 * and the record is as safe to reclaim as `not-started`. Apple Container does
 * not share these exit-code semantics.
 */
const DOCKER_RUN_REFUSED_EXIT_CODE = 125;

function dockerRunProvesCreationDidNotStart(record: ContainerCreationRecord): boolean {
  return (
    record.runtime === 'docker' &&
    record.state === 'wrapper-completed' &&
    record.exitCode === DOCKER_RUN_REFUSED_EXIT_CODE &&
    record.creationConfirmedAtMs === undefined
  );
}

function canPruneAfterWrapperClose(record: ContainerCreationRecord): boolean {
  return (
    record.state === 'not-started' ||
    dockerRunProvesCreationDidNotStart(record) ||
    (record.state === 'wrapper-completed' && record.creationConfirmedAtMs !== undefined)
  );
}

function canPruneAfterStableObservation(
  record: ContainerCreationRecord,
  creationProofsPresentBeforeAbsenceCheck: ReadonlySet<string>,
): boolean {
  return (
    record.state === 'not-started' ||
    dockerRunProvesCreationDidNotStart(record) ||
    (record.creationConfirmedAtMs !== undefined && creationProofsPresentBeforeAbsenceCheck.has(record.containerName))
  );
}

function readCreationReceipt(
  record: ContainerCreationRecord,
): { status: 'absent' } | { status: 'valid'; proof: 'cidfile-name' | 'cidfile-id'; value: string } {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(record.receiptPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent' };
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Container creation receipt is not a regular file: ${record.receiptPath}`);
  }
  if (stat.size > 512) throw new Error(`Container creation receipt is unexpectedly large: ${record.receiptPath}`);
  const content = fs.readFileSync(record.receiptPath, 'utf8');
  const proof = receiptProofForRuntime(record.runtime, record.containerName, content);
  if (!proof) {
    throw new Error(
      record.runtime === 'apple-container'
        ? `Apple Container creation receipt must exactly equal ${record.containerName}`
        : 'Docker creation receipt must be exactly one 64-hex container id',
    );
  }
  fs.chmodSync(record.receiptPath, 0o600);
  return { status: 'valid', proof, value: content };
}

function recordReceiptIfPresent(
  installId: string,
  ledgerPath: string,
  token: ContainerCreationToken,
): ContainerCreationRecord {
  let record = readStartedContainerLedger(installId, ledgerPath).creations.find(
    (candidate) => candidate.containerName === token.containerName && candidate.operationId === token.operationId,
  );
  if (!record) throw new Error(`Container creation record is missing for ${token.containerName}`);
  const receipt = readCreationReceipt(record);
  if (receipt.status === 'valid' && record.creationConfirmedAtMs === undefined) {
    recordContainerRuntimeObserved(installId, ledgerPath, token, receipt.proof, receipt.value);
    record = readStartedContainerLedger(installId, ledgerPath).creations.find(
      (candidate) => candidate.containerName === token.containerName && candidate.operationId === token.operationId,
    )!;
  }
  return record;
}

function removeCreationRecord(installId: string, ledgerPath: string, token: ContainerCreationToken): void {
  const ledger = readStartedContainerLedger(installId, ledgerPath);
  const creations = ledger.creations.filter(
    (record) => !(record.containerName === token.containerName && record.operationId === token.operationId),
  );
  if (creations.length === ledger.creations.length) return;
  writeStartedContainerLedger(ledgerPath, { ...ledger, creations });
  fs.rmSync(token.receiptPath, { force: true });
}

export function reconcileContainerCreation(
  installId: string,
  ledgerPath: string,
  token: ContainerCreationToken,
  operations: ContainerOwnershipOperations = defaultOperations(),
): ContainerCreationReconcileResult {
  const errors: string[] = [];
  let ledger: StartedContainerLedger;
  try {
    ledger = readStartedContainerLedger(installId, ledgerPath);
  } catch (err) {
    return {
      containerName: token.containerName,
      removed: false,
      state: 'missing',
      runtimePresent: false,
      backingPresent: false,
      errors: [`ledger discovery failed: ${errorMessage(err)}`],
    };
  }
  let record = ledger.creations.find(
    (candidate) => candidate.containerName === token.containerName && candidate.operationId === token.operationId,
  );
  if (!record) {
    return {
      containerName: token.containerName,
      removed: true,
      state: 'missing',
      runtimePresent: false,
      backingPresent: false,
      errors,
    };
  }

  try {
    record = recordReceiptIfPresent(installId, ledgerPath, token);
  } catch (err) {
    errors.push(`creation receipt discovery failed: ${errorMessage(err)}`);
  }

  let runtimePresent = false;
  try {
    runtimePresent = operations.listRuntimeContainerNames(installId).includes(token.containerName);
    if (runtimePresent && record.creationConfirmedAtMs === undefined) {
      recordContainerRuntimeObserved(installId, ledgerPath, token);
      record = readStartedContainerLedger(installId, ledgerPath).creations.find(
        (candidate) => candidate.containerName === token.containerName && candidate.operationId === token.operationId,
      )!;
    }
  } catch (err) {
    errors.push(`runtime listing failed: ${errorMessage(err)}`);
  }

  let backingPresent = false;
  try {
    backingPresent = operations.listBackingRuntimePids(token.containerName).length > 0;
  } catch (err) {
    errors.push(`backing-runtime discovery failed: ${errorMessage(err)}`);
  }

  if (!runtimePresent && !backingPresent && errors.length === 0 && canPruneAfterWrapperClose(record)) {
    try {
      removeCreationRecord(installId, ledgerPath, token);
      return {
        containerName: token.containerName,
        removed: true,
        state: record.state,
        runtimePresent,
        backingPresent,
        errors,
      };
    } catch (err) {
      errors.push(`ledger update failed: ${errorMessage(err)}`);
    }
  }
  return {
    containerName: token.containerName,
    removed: false,
    state: record.state,
    runtimePresent,
    backingPresent,
    errors,
  };
}

export function inspectContainerOwnership(options: ContainerOwnershipOptions): ContainerOwnershipSnapshot {
  const { installId, ledgerPath } = options;
  assertInstallId(installId);
  const operations = options.operations ?? defaultOperations();
  const discoveryErrors: string[] = [];
  let runtimeContainers: string[] = [];
  let ledgerContainers: string[] = [];

  try {
    runtimeContainers = sortedUnique(operations.listRuntimeContainerNames(installId));
  } catch (err) {
    discoveryErrors.push(`runtime listing failed: ${errorMessage(err)}`);
  }
  try {
    ledgerContainers = readStartedContainerLedger(installId, ledgerPath).creations.map(
      (creation) => creation.containerName,
    );
  } catch (err) {
    discoveryErrors.push(`ledger discovery failed: ${errorMessage(err)}`);
  }

  const candidates = sortedUnique([...runtimeContainers, ...ledgerContainers]);
  const backingContainers: string[] = [];
  for (const name of candidates) {
    try {
      if (operations.listBackingRuntimePids(name).length > 0) backingContainers.push(name);
    } catch (err) {
      discoveryErrors.push(`backing-runtime discovery failed for ${name}: ${errorMessage(err)}`);
    }
  }

  return {
    runtimeContainers,
    ledgerContainers,
    backingContainers: sortedUnique(backingContainers),
    remaining: sortedUnique([...runtimeContainers, ...backingContainers]),
    discoveryErrors,
  };
}

function attemptRuntimeFallback(name: string, operations: ContainerOwnershipOperations, errors: string[]): void {
  try {
    operations.killRuntimeContainer(name);
  } catch (err) {
    if (!isContainerNotFoundError(err)) errors.push(`kill failed: ${errorMessage(err)}`);
  }
  try {
    operations.deleteRuntimeContainer(name);
  } catch (err) {
    if (!isContainerNotFoundError(err)) errors.push(`delete failed: ${errorMessage(err)}`);
  }
}

function observeRuntimeCreations(
  installId: string,
  ledgerPath: string,
  runtimeContainers: readonly string[],
  discoveryErrors: string[],
): void {
  let ledger: StartedContainerLedger;
  try {
    ledger = readStartedContainerLedger(installId, ledgerPath);
  } catch (err) {
    discoveryErrors.push(`ledger discovery failed before runtime observation: ${errorMessage(err)}`);
    return;
  }
  const runtimeSet = new Set(runtimeContainers);
  let changed = false;
  const now = Date.now();
  const creations = ledger.creations.map((record) => {
    if (!runtimeSet.has(record.containerName) || record.creationConfirmedAtMs !== undefined) return record;
    if (record.state === 'not-started') {
      discoveryErrors.push(`runtime object appeared for not-started creation ${record.containerName}`);
      return record;
    }
    changed = true;
    return {
      ...record,
      creationConfirmedAtMs: now,
      confirmationProof: 'runtime-list' as const,
      updatedAtMs: now,
    };
  });
  if (!changed) return;
  try {
    writeStartedContainerLedger(ledgerPath, { ...ledger, creations });
  } catch (err) {
    discoveryErrors.push(`ledger runtime-observation update failed: ${errorMessage(err)}`);
  }
}

function observeCreationReceipts(installId: string, ledgerPath: string, discoveryErrors: string[]): void {
  let ledger: StartedContainerLedger;
  try {
    ledger = readStartedContainerLedger(installId, ledgerPath);
  } catch (err) {
    discoveryErrors.push(`ledger discovery failed before receipt observation: ${errorMessage(err)}`);
    return;
  }
  const now = Date.now();
  let changed = false;
  const creations = ledger.creations.map((record) => {
    let receipt: ReturnType<typeof readCreationReceipt>;
    try {
      receipt = readCreationReceipt(record);
    } catch (err) {
      discoveryErrors.push(`creation receipt discovery failed for ${record.containerName}: ${errorMessage(err)}`);
      return record;
    }
    if (receipt.status === 'absent' || record.creationConfirmedAtMs !== undefined) return record;
    if (record.state === 'not-started') {
      discoveryErrors.push(`creation receipt appeared for not-started creation ${record.containerName}`);
      return record;
    }
    changed = true;
    return {
      ...record,
      creationConfirmedAtMs: now,
      confirmationProof: receipt.proof,
      creationReceiptValue: receipt.value,
      updatedAtMs: now,
    };
  });
  if (!changed) return;
  try {
    writeStartedContainerLedger(ledgerPath, { ...ledger, creations });
  } catch (err) {
    discoveryErrors.push(`ledger receipt-observation update failed: ${errorMessage(err)}`);
  }
}

export function cleanupOwnedContainers(options: ContainerOwnershipOptions): ContainerCleanupResult {
  const { installId, ledgerPath } = options;
  assertInstallId(installId);
  const operations = options.operations ?? defaultOperations();
  const discoveryErrors: string[] = [];
  observeCreationReceipts(installId, ledgerPath, discoveryErrors);
  const initial = inspectContainerOwnership({ installId, ledgerPath, operations });
  discoveryErrors.push(...initial.discoveryErrors);
  if (initial.discoveryErrors.length === 0) {
    observeRuntimeCreations(installId, ledgerPath, initial.runtimeContainers, discoveryErrors);
  }
  const creationProofsPresentBeforeAbsenceCheck = new Set(initial.runtimeContainers);
  try {
    for (const record of readStartedContainerLedger(installId, ledgerPath).creations) {
      if (record.creationConfirmedAtMs !== undefined) {
        creationProofsPresentBeforeAbsenceCheck.add(record.containerName);
      }
    }
  } catch (err) {
    discoveryErrors.push(`ledger discovery failed before cleanup attempts: ${errorMessage(err)}`);
  }
  const attempted = sortedUnique([...initial.runtimeContainers, ...initial.ledgerContainers]);
  const attemptErrors = new Map<string, string[]>();

  for (const name of attempted) {
    const errors: string[] = [];
    const runtimeOwnershipProved = initial.runtimeContainers.includes(name);
    if (runtimeOwnershipProved) {
      let stoppedCleanly = false;
      try {
        operations.stopContainer(name);
        stoppedCleanly = true;
      } catch (err) {
        if (isContainerNotFoundError(err)) stoppedCleanly = true;
        else errors.push(`stop failed: ${errorMessage(err)}`);
      }
      if (!stoppedCleanly) {
        attemptRuntimeFallback(name, operations, errors);
      } else {
        try {
          operations.deleteRuntimeContainer(name);
        } catch (err) {
          if (!isContainerNotFoundError(err)) errors.push(`delete failed: ${errorMessage(err)}`);
        }
      }
    }
    if (operations.runtimeBin === 'container' && name.startsWith(containerNamePrefix(installId))) {
      try {
        operations.forceKillBackingRuntime(name);
      } catch (err) {
        errors.push(`backing-runtime kill failed: ${errorMessage(err)}`);
      }
    }
    attemptErrors.set(name, errors);
  }

  const finalSnapshot = inspectContainerOwnership({ installId, ledgerPath, operations });
  discoveryErrors.push(...finalSnapshot.discoveryErrors);
  if (finalSnapshot.discoveryErrors.length === 0) {
    observeRuntimeCreations(installId, ledgerPath, finalSnapshot.runtimeContainers, discoveryErrors);
  }
  observeCreationReceipts(installId, ledgerPath, discoveryErrors);

  let finalLedger: StartedContainerLedger | undefined;
  try {
    finalLedger = readStartedContainerLedger(installId, ledgerPath);
  } catch (err) {
    discoveryErrors.push(`ledger finalization failed: ${errorMessage(err)}`);
  }

  const runtimeOrBacking = new Set(finalSnapshot.remaining);
  const retainedCreations: ContainerCreationRecord[] = [];
  const unresolvedNames = new Set<string>();
  if (finalLedger) {
    for (const record of finalLedger.creations) {
      if (runtimeOrBacking.has(record.containerName)) {
        retainedCreations.push(record);
        continue;
      }
      if (
        discoveryErrors.length > 0 ||
        !canPruneAfterStableObservation(record, creationProofsPresentBeforeAbsenceCheck)
      ) {
        retainedCreations.push(record);
        unresolvedNames.add(record.containerName);
      }
    }
    if (retainedCreations.length !== finalLedger.creations.length && discoveryErrors.length === 0) {
      const prunedCreations = finalLedger.creations.filter(
        (record) => !retainedCreations.some((retained) => retained.operationId === record.operationId),
      );
      try {
        writeStartedContainerLedger(ledgerPath, { ...finalLedger, creations: retainedCreations });
        for (const record of prunedCreations) fs.rmSync(record.receiptPath, { force: true });
      } catch (err) {
        discoveryErrors.push(`ledger update failed: ${errorMessage(err)}`);
        for (const record of finalLedger.creations) unresolvedNames.add(record.containerName);
      }
    }
  }

  let remaining = sortedUnique([...finalSnapshot.remaining, ...unresolvedNames]);
  if (discoveryErrors.length > 0) remaining = sortedUnique([...remaining, ...attempted]);
  const remainingSet = new Set(remaining);
  const failed = remaining.map((containerName) => {
    const record = finalLedger?.creations.find((candidate) => candidate.containerName === containerName);
    const unresolved =
      record &&
      !runtimeOrBacking.has(containerName) &&
      !canPruneAfterStableObservation(record, creationProofsPresentBeforeAbsenceCheck);
    return {
      containerName,
      errors: [
        ...(attemptErrors.get(containerName) ?? []),
        ...(unresolved
          ? [
              record.creationConfirmedAtMs !== undefined
                ? 'container creation was confirmed after cleanup attempts; retry is required before pruning'
                : `creation result is ${record.state}${
                    record.exitCode === undefined ? '' : ` (exit ${record.exitCode})`
                  }${
                    record.signal === undefined ? '' : ` (signal ${record.signal})`
                  }; no cidfile or runtime observation proves whether creation finished; ` +
                  `once you have confirmed no container named ${containerName} exists, clear the record with: ` +
                  confirmAbsentCommand(containerName),
            ]
          : ['container, backing runtime, or durable creation record remains']),
      ],
    };
  });
  return {
    attempted,
    stopped: attempted.filter((name) => !remainingSet.has(name)),
    failed,
    remaining,
    discoveryErrors,
  };
}

export function clearCreationConfirmedAbsent(
  options: ContainerOwnershipOptions & { containerName: string },
): ContainerCreationClearResult {
  const { installId, ledgerPath, containerName } = options;
  assertInstallId(installId);
  assertLedgerContainerName(installId, containerName);
  const operations = options.operations ?? defaultOperations();
  const errors: string[] = [];
  const refused = (record: ContainerCreationRecord | null): ContainerCreationClearResult => ({
    containerName,
    cleared: false,
    record,
    errors,
  });

  observeCreationReceipts(installId, ledgerPath, errors);
  let record: ContainerCreationRecord | null = null;
  try {
    record =
      readStartedContainerLedger(installId, ledgerPath).creations.find(
        (candidate) => candidate.containerName === containerName,
      ) ?? null;
  } catch (err) {
    errors.push(`ledger discovery failed: ${errorMessage(err)}`);
  }
  if (errors.length > 0) return refused(record);
  if (!record) {
    errors.push(`the started-container ledger has no record for ${containerName}`);
    return refused(null);
  }
  if (record.creationConfirmedAtMs !== undefined) {
    errors.push(
      `creation of ${containerName} is confirmed by ${record.confirmationProof}; run cleanup-orphans without ${CONFIRM_ABSENT_FLAG}`,
    );
    return refused(record);
  }
  if (canPruneAfterStableObservation(record, new Set())) {
    errors.push(`ordinary cleanup can resolve ${containerName}; run cleanup-orphans without ${CONFIRM_ABSENT_FLAG}`);
    return refused(record);
  }

  try {
    if (operations.listRuntimeContainerNames(installId).includes(containerName)) {
      errors.push(`the runtime still lists ${containerName}`);
    }
  } catch (err) {
    errors.push(`runtime listing failed: ${errorMessage(err)}`);
  }
  try {
    const pids = operations.listBackingRuntimePids(containerName);
    if (pids.length > 0) errors.push(`backing runtime for ${containerName} is still running (PID ${pids.join(', ')})`);
  } catch (err) {
    errors.push(`backing-runtime discovery failed: ${errorMessage(err)}`);
  }
  try {
    const pids = operations.listCreationWrapperPids(containerName);
    if (pids.length > 0) errors.push(`a run wrapper for ${containerName} is still running (PID ${pids.join(', ')})`);
  } catch (err) {
    errors.push(`creation-wrapper discovery failed: ${errorMessage(err)}`);
  }
  if (errors.length > 0) return refused(record);

  try {
    removeCreationRecord(installId, ledgerPath, record);
  } catch (err) {
    errors.push(`ledger update failed: ${errorMessage(err)}`);
    return refused(record);
  }
  let eventError: string | undefined;
  try {
    queueRuntimeEventFile(hostRuntimeEventsPendingDir(path.dirname(ledgerPath)), {
      severity: 'info',
      summary: `Operator cleared the unresolved creation record for ${containerName}`,
      detail: {
        kind: 'container.creation-record-cleared',
        containerName,
        state: record.state,
        reservedAt: new Date(record.reservedAtMs).toISOString(),
        ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
        ...(record.signal === undefined ? {} : { signal: record.signal }),
      },
    });
  } catch (err) {
    eventError = errorMessage(err);
  }
  return { containerName, cleared: true, record, errors, ...(eventError === undefined ? {} : { eventError }) };
}

export function containerCleanupSucceeded(result: ContainerCleanupResult): boolean {
  return result.failed.length === 0 && result.remaining.length === 0 && result.discoveryErrors.length === 0;
}
