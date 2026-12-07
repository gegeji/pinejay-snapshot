import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearCreationConfirmedAbsent,
  cleanupOwnedContainers,
  confirmAbsentCommand,
  containerCleanupSucceeded,
  containerCreationReceiptPath,
  containerInstallLabel,
  containerNamePrefix,
  inspectContainerOwnership,
  readStartedContainerLedger,
  reconcileContainerCreation,
  recordContainerBeforeSpawn,
  recordContainerRuntimeObserved,
  recordContainerSpawnNotStarted,
  recordContainerWrapperFinished,
  type ContainerCreationToken,
  type ContainerOwnershipOperations,
} from './container-ownership.js';

vi.mock('./container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runtime.js')>()),
  CONTAINER_RUNTIME_BIN: 'container',
}));

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const OTHER_INSTALL_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const tempDirectories: string[] = [];
const owned = (suffix: string) => `${containerNamePrefix(INSTALL_ID)}${suffix}`;

function tempLedger(): { directory: string; ledgerPath: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-container-ownership-'));
  tempDirectories.push(directory);
  return { directory, ledgerPath: path.join(directory, 'started-containers.json') };
}

function operations(overrides: Partial<ContainerOwnershipOperations> = {}): ContainerOwnershipOperations {
  return {
    runtimeBin: 'container',
    listRuntimeContainerNames: vi.fn(() => []),
    stopContainer: vi.fn(),
    killRuntimeContainer: vi.fn(),
    deleteRuntimeContainer: vi.fn(),
    forceKillBackingRuntime: vi.fn(() => false),
    listBackingRuntimePids: vi.fn(() => []),
    listCreationWrapperPids: vi.fn(() => []),
    ...overrides,
  };
}

function writeReceipt(token: ContainerCreationToken): void {
  fs.writeFileSync(token.receiptPath, token.containerName, { mode: 0o600 });
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('started-container creation ledger', () => {
  it('reserves a unique operation and private cidfile path before spawn', () => {
    const { directory, ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('a-1'));
    const ledger = readStartedContainerLedger(INSTALL_ID, ledgerPath);

    expect(containerInstallLabel(INSTALL_ID)).toBe(`nanoclaw-install=${INSTALL_ID}`);
    expect(token.receiptPath).toBe(containerCreationReceiptPath(ledgerPath, token.containerName));
    expect(ledger.formatVersion).toBe(2);
    expect(ledger.creations).toEqual([
      expect.objectContaining({
        containerName: owned('a-1'),
        operationId: token.operationId,
        receiptPath: token.receiptPath,
        state: 'reserved',
      }),
    ]);
    expect(fs.statSync(ledgerPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(token.receiptPath)).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(directory).sort()).toEqual(['container-creation-receipts', 'started-containers.json']);
    expect(() => recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('a-1'))).toThrow(/already reserved/);
  });

  it('imports a v1 name conservatively as an unknown reservation', () => {
    const { ledgerPath } = tempLedger();
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({ formatVersion: 1, installId: INSTALL_ID, containerNames: [owned('legacy')] }),
    );

    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toEqual([
      {
        containerName: owned('legacy'),
        operationId: 'legacy-v1-unknown',
        receiptPath: containerCreationReceiptPath(ledgerPath, owned('legacy')),
        runtime: 'apple-container',
        reservedAtMs: 0,
        updatedAtMs: 0,
        state: 'reserved',
      },
    ]);
  });

  it('fails closed on corrupt JSON, wrong install id, duplicate names and forged receipt paths', () => {
    const { ledgerPath } = tempLedger();
    fs.writeFileSync(ledgerPath, '{');
    expect(() => readStartedContainerLedger(INSTALL_ID, ledgerPath)).toThrow(/not valid JSON/);

    fs.writeFileSync(ledgerPath, JSON.stringify({ formatVersion: 1, installId: OTHER_INSTALL_ID, containerNames: [] }));
    expect(() => readStartedContainerLedger(INSTALL_ID, ledgerPath)).toThrow(/does not match/);

    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({ formatVersion: 1, installId: INSTALL_ID, containerNames: [owned('a'), owned('a')] }),
    );
    expect(() => readStartedContainerLedger(INSTALL_ID, ledgerPath)).toThrow(/duplicates/);

    const token = recordContainerBeforeSpawn(INSTALL_ID, `${ledgerPath}.fresh`, owned('valid'));
    const ledger = readStartedContainerLedger(INSTALL_ID, `${ledgerPath}.fresh`);
    ledger.creations[0].receiptPath = '/tmp/forged';
    fs.writeFileSync(`${ledgerPath}.fresh`, JSON.stringify(ledger));
    expect(() => readStartedContainerLedger(INSTALL_ID, `${ledgerPath}.fresh`)).toThrow(/receiptPath does not match/);
    expect(token.receiptPath).not.toBe('/tmp/forged');
  });

  it('rejects persisted cidfile proof that does not match the recorded runtime', () => {
    const { ledgerPath } = tempLedger();
    recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('forged-runtime-proof'));
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as {
      creations: Array<Record<string, unknown>>;
    };
    Object.assign(parsed.creations[0]!, {
      creationConfirmedAtMs: Date.now(),
      confirmationProof: 'cidfile-id',
      creationReceiptValue: 'a'.repeat(64),
    });
    const corruptSource = `${JSON.stringify(parsed)}\n`;
    fs.writeFileSync(ledgerPath, corruptSource);

    expect(() => readStartedContainerLedger(INSTALL_ID, ledgerPath)).toThrow(/does not match its runtime/);
    const result = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: operations() });

    expect(containerCleanupSucceeded(result)).toBe(false);
    expect(result.discoveryErrors).toEqual(
      expect.arrayContaining([expect.stringContaining('receipt proof does not match its runtime')]),
    );
    expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(corruptSource);
  });

  it('does not erase a valid ledger when atomic rename fails', () => {
    const { ledgerPath } = tempLedger();
    recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('first'));
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('rename failed');
    });

    expect(() => recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('second'))).toThrow('rename failed');
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations.map((record) => record.containerName)).toEqual([
      owned('first'),
    ]);
  });

  it('refuses a symlinked receipt directory before reserving a name', () => {
    const { directory, ledgerPath } = tempLedger();
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-receipt-target-'));
    tempDirectories.push(target);
    fs.symlinkSync(target, path.join(directory, 'container-creation-receipts'));

    expect(() => recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('symlink'))).toThrow(
      /receipt directory is not a real directory/,
    );
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it('records explicit not-started, completed, interrupted and positive-observation outcomes', () => {
    const { ledgerPath } = tempLedger();
    const notStarted = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('not-started'));
    const completed = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('completed'));
    const interrupted = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('interrupted'));
    const observed = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('observed'));

    recordContainerSpawnNotStarted(INSTALL_ID, ledgerPath, notStarted);
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, completed, { code: 0, signal: null });
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, interrupted, { code: null, signal: 'SIGKILL' });
    recordContainerRuntimeObserved(INSTALL_ID, ledgerPath, observed);

    const byName = new Map(
      readStartedContainerLedger(INSTALL_ID, ledgerPath).creations.map((record) => [record.containerName, record]),
    );
    expect(byName.get(notStarted.containerName)?.state).toBe('not-started');
    expect(byName.get(completed.containerName)).toEqual(
      expect.objectContaining({ state: 'wrapper-completed', exitCode: 0 }),
    );
    expect(byName.get(interrupted.containerName)).toEqual(
      expect.objectContaining({ state: 'wrapper-interrupted', signal: 'SIGKILL' }),
    );
    expect(byName.get(observed.containerName)).toEqual(
      expect.objectContaining({ confirmationProof: 'runtime-list', creationConfirmedAtMs: expect.any(Number) }),
    );
  });
});

describe('single creation reconciliation', () => {
  it('uses a valid cidfile as create+bootstrap proof and removes a finished absent record', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('receipt'));
    writeReceipt(token);
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, token, { code: 1, signal: null });

    const result = reconcileContainerCreation(INSTALL_ID, ledgerPath, token, operations());

    expect(result).toEqual({
      containerName: token.containerName,
      removed: true,
      state: 'wrapper-completed',
      runtimePresent: false,
      backingPresent: false,
      errors: [],
    });
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toEqual([]);
    expect(fs.existsSync(token.receiptPath)).toBe(false);
  });

  it('accepts Docker cidfiles as strict 64-hex container ids and records their exact value', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('docker-receipt'), 'docker');
    const dockerId = 'a'.repeat(64);
    fs.writeFileSync(token.receiptPath, dockerId);
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, token, { code: null, signal: 'SIGTERM' });
    const presentOps = operations({
      runtimeBin: 'docker',
      listRuntimeContainerNames: vi.fn(() => [token.containerName]),
    });

    const result = reconcileContainerCreation(INSTALL_ID, ledgerPath, token, presentOps);
    const record = readStartedContainerLedger(INSTALL_ID, ledgerPath).creations[0];

    expect(result.removed).toBe(false);
    expect(record).toEqual(
      expect.objectContaining({ confirmationProof: 'cidfile-id', creationReceiptValue: dockerId }),
    );
  });

  it('never removes an interrupted unconfirmed operation from empty samples', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('unknown'));
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, token, { code: null, signal: 'SIGTERM' });

    const result = reconcileContainerCreation(INSTALL_ID, ledgerPath, token, operations());

    expect(result.removed).toBe(false);
    expect(result.state).toBe('wrapper-interrupted');
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toHaveLength(1);
  });

  it('reclaims a docker run the daemon refused, because exit 125 means no container was created', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('docker-refused'), 'docker');
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, token, { code: 125, signal: null });

    const result = reconcileContainerCreation(INSTALL_ID, ledgerPath, token, operations({ runtimeBin: 'docker' }));

    expect(result.removed).toBe(true);
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toEqual([]);
  });

  it('keeps a docker exit 127, which reports a created container whose command was not found', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('docker-badcmd'), 'docker');
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, token, { code: 127, signal: null });

    const result = reconcileContainerCreation(INSTALL_ID, ledgerPath, token, operations({ runtimeBin: 'docker' }));

    expect(result.removed).toBe(false);
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toHaveLength(1);
  });

  it('does not read docker exit codes into Apple Container results', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('apple-125'));
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, token, { code: 125, signal: null });

    const result = reconcileContainerCreation(INSTALL_ID, ledgerPath, token, operations());

    expect(result.removed).toBe(false);
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toHaveLength(1);
  });

  it('does not treat an interrupted wrapper cidfile as proof that cleanup finished', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('interrupted-receipt'));
    writeReceipt(token);
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, token, { code: null, signal: 'SIGKILL' });

    const result = reconcileContainerCreation(INSTALL_ID, ledgerPath, token, operations());

    expect(result.removed).toBe(false);
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toEqual([
      expect.objectContaining({
        containerName: token.containerName,
        state: 'wrapper-interrupted',
        confirmationProof: 'cidfile-name',
      }),
    ]);
  });

  it('rejects a malformed or mismatched cidfile rather than treating it as proof', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('bad-receipt'));
    fs.writeFileSync(token.receiptPath, 'another-container\n');

    const result = reconcileContainerCreation(INSTALL_ID, ledgerPath, token, operations());

    expect(result.removed).toBe(false);
    expect(result.errors).toEqual([expect.stringContaining('must exactly equal')]);
  });

  it('binds cidfile syntax to the runtime recorded before spawn', () => {
    const { ledgerPath } = tempLedger();
    const appleId = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('apple-id'));
    const appleWhitespace = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('apple-whitespace'));
    const dockerName = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('docker-name'), 'docker');
    fs.writeFileSync(appleId.receiptPath, 'a'.repeat(64));
    fs.writeFileSync(appleWhitespace.receiptPath, ` ${appleWhitespace.containerName}\n`);
    fs.writeFileSync(dockerName.receiptPath, dockerName.containerName);

    const appleIdResult = reconcileContainerCreation(INSTALL_ID, ledgerPath, appleId, operations());
    const appleWhitespaceResult = reconcileContainerCreation(INSTALL_ID, ledgerPath, appleWhitespace, operations());
    const dockerNameResult = reconcileContainerCreation(
      INSTALL_ID,
      ledgerPath,
      dockerName,
      operations({ runtimeBin: 'docker' }),
    );

    expect(appleIdResult.errors).toEqual([expect.stringContaining('Apple Container')]);
    expect(appleWhitespaceResult.errors).toEqual([expect.stringContaining('Apple Container')]);
    expect(dockerNameResult.errors).toEqual([expect.stringContaining('Docker')]);
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toHaveLength(3);
  });
});

describe('cleanupOwnedContainers', () => {
  it('does not lose a delayed Apple object after any number of early empty lists', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('delayed'));
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, token, { code: null, signal: 'SIGKILL' });
    const firstOps = operations();

    const first = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: firstOps });
    const second = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: firstOps });

    expect(containerCleanupSucceeded(first)).toBe(false);
    expect(containerCleanupSucceeded(second)).toBe(false);
    expect(first.remaining).toEqual([token.containerName]);
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toHaveLength(1);

    const samples = [[token.containerName], []];
    const stop = vi.fn();
    const remove = vi.fn();
    const lateOps = operations({
      listRuntimeContainerNames: vi.fn(() => samples.shift() ?? []),
      stopContainer: stop,
      deleteRuntimeContainer: remove,
    });
    const late = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: lateOps });

    expect(containerCleanupSucceeded(late)).toBe(true);
    expect(stop).toHaveBeenCalledWith(token.containerName);
    expect(remove).toHaveBeenCalledWith(token.containerName);
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toEqual([]);
  });

  it('prunes an explicit not-started record but retains an unconfirmed completed wrapper', () => {
    const { ledgerPath } = tempLedger();
    const notStarted = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('not-started'));
    const completed = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('completed'));
    recordContainerSpawnNotStarted(INSTALL_ID, ledgerPath, notStarted);
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, completed, { code: 125, signal: null });

    const result = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: operations() });

    expect(containerCleanupSucceeded(result)).toBe(false);
    expect(result.remaining).toEqual([completed.containerName]);
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations.map((record) => record.containerName)).toEqual([
      completed.containerName,
    ]);
  });

  it('clears docker runs refused by the daemon so a missing image cannot block the next startup', () => {
    const { ledgerPath } = tempLedger();
    const refused = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('docker-refused'), 'docker');
    const created = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('docker-created'), 'docker');
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, refused, { code: 125, signal: null });
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, created, { code: 127, signal: null });

    const result = cleanupOwnedContainers({
      installId: INSTALL_ID,
      ledgerPath,
      operations: operations({ runtimeBin: 'docker' }),
    });

    expect(result.remaining).toEqual([created.containerName]);
    expect(result.failed).toEqual([
      expect.objectContaining({
        containerName: created.containerName,
        errors: [expect.stringContaining('wrapper-completed (exit 127)')],
      }),
    ]);
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations.map((record) => record.containerName)).toEqual([
      created.containerName,
    ]);
  });

  it('retains a cidfile that appears after the final runtime snapshot until a new cleanup pass', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('late-receipt'));
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, token, { code: null, signal: 'SIGKILL' });
    let runtimeCall = 0;
    const firstOps = operations({
      listRuntimeContainerNames: vi.fn(() => {
        runtimeCall += 1;
        if (runtimeCall === 2) writeReceipt(token);
        return [];
      }),
    });

    const first = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: firstOps });

    expect(containerCleanupSucceeded(first)).toBe(false);
    expect(first.remaining).toEqual([token.containerName]);
    expect(first.failed[0]?.errors).toContain(
      'container creation was confirmed after cleanup attempts; retry is required before pruning',
    );
    expect(firstOps.stopContainer).not.toHaveBeenCalled();
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toHaveLength(1);

    const secondOps = operations();
    const second = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: secondOps });

    expect(containerCleanupSucceeded(second)).toBe(true);
    expect(secondOps.stopContainer).not.toHaveBeenCalled();
    expect(secondOps.deleteRuntimeContainer).not.toHaveBeenCalled();
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toEqual([]);
  });

  it('keeps all attempted names when final discovery cannot prove absence', () => {
    const { ledgerPath } = tempLedger();
    const token = recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned('uncertain'));
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, token, { code: 0, signal: null });
    let runtimeCall = 0;
    const ops = operations({
      listRuntimeContainerNames: vi.fn(() => {
        runtimeCall += 1;
        if (runtimeCall === 2) throw new Error('final list failed');
        return [];
      }),
    });

    const result = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: ops });

    expect(result.remaining).toEqual([token.containerName]);
    expect(result.discoveryErrors).toContain('runtime listing failed: final list failed');
    expect(readStartedContainerLedger(INSTALL_ID, ledgerPath).creations).toHaveLength(1);
  });

  it('cleans exact-label runtime objects without requiring a ledger record', () => {
    const { ledgerPath } = tempLedger();
    const runtimeSamples = [['nanoclaw-label'], []];
    const stop = vi.fn();
    const remove = vi.fn();
    const ops = operations({
      listRuntimeContainerNames: vi.fn(() => runtimeSamples.shift() ?? []),
      stopContainer: stop,
      deleteRuntimeContainer: remove,
    });

    const result = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: ops });

    expect(containerCleanupSucceeded(result)).toBe(true);
    expect(stop).toHaveBeenCalledWith('nanoclaw-label');
    expect(remove).toHaveBeenCalledWith('nanoclaw-label');
  });

  it('deletes a stopped Docker object after a successful stop attempt', () => {
    const { ledgerPath } = tempLedger();
    const runtimeSamples = [[owned('docker-stopped')], []];
    const stop = vi.fn();
    const remove = vi.fn();
    const ops = operations({
      runtimeBin: 'docker',
      listRuntimeContainerNames: vi.fn(() => runtimeSamples.shift() ?? []),
      stopContainer: stop,
      deleteRuntimeContainer: remove,
    });

    const result = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: ops });

    expect(containerCleanupSucceeded(result)).toBe(true);
    expect(stop).toHaveBeenCalledWith(owned('docker-stopped'));
    expect(remove).toHaveBeenCalledWith(owned('docker-stopped'));
  });
});

describe('a Host killed while starting a container', () => {
  function killedMidStart(ledgerPath: string, suffix: string): ContainerCreationToken {
    return recordContainerBeforeSpawn(INSTALL_ID, ledgerPath, owned(suffix));
  }

  function ledgerNames(ledgerPath: string): string[] {
    return readStartedContainerLedger(INSTALL_ID, ledgerPath).creations.map((record) => record.containerName);
  }

  it('blocks the next startup and names the command that clears the record', () => {
    const { ledgerPath } = tempLedger();
    const token = killedMidStart(ledgerPath, 'killed');

    const result = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: operations() });

    expect(containerCleanupSucceeded(result)).toBe(false);
    expect(result.failed).toEqual([
      {
        containerName: token.containerName,
        errors: [expect.stringContaining(confirmAbsentCommand(token.containerName))],
      },
    ]);
    expect(confirmAbsentCommand(token.containerName)).toBe(
      `node dist/host-runtime/control-cli.js cleanup-orphans --confirm-absent ${token.containerName}`,
    );
  });

  it('lets the next startup succeed once the operator clears a confirmed-absent record', () => {
    const { ledgerPath } = tempLedger();
    const reserved = killedMidStart(ledgerPath, 'reserved');
    const interrupted = killedMidStart(ledgerPath, 'interrupted');
    recordContainerWrapperFinished(INSTALL_ID, ledgerPath, interrupted, { code: null, signal: 'SIGKILL' });
    const running = killedMidStart(ledgerPath, 'running');
    const ops = operations({ listRuntimeContainerNames: vi.fn(() => [running.containerName]) });

    for (const token of [reserved, interrupted]) {
      const clear = clearCreationConfirmedAbsent({
        installId: INSTALL_ID,
        ledgerPath,
        containerName: token.containerName,
        operations: ops,
      });
      expect(clear).toMatchObject({ cleared: true, errors: [] });
      expect(clear.record).toMatchObject({ containerName: token.containerName, operationId: token.operationId });
    }
    expect(
      clearCreationConfirmedAbsent({
        installId: INSTALL_ID,
        ledgerPath,
        containerName: reserved.containerName,
        operations: ops,
      }).cleared,
    ).toBe(false);
    expect(ledgerNames(ledgerPath)).toEqual([running.containerName]);
    expect(ops.stopContainer).not.toHaveBeenCalled();

    const samples = [[running.containerName], []];
    const startupOps = operations({ listRuntimeContainerNames: vi.fn(() => samples.shift() ?? []) });
    const startup = cleanupOwnedContainers({ installId: INSTALL_ID, ledgerPath, operations: startupOps });
    expect(containerCleanupSucceeded(startup)).toBe(true);
    expect(startupOps.stopContainer).toHaveBeenCalledWith(running.containerName);
    expect(ledgerNames(ledgerPath)).toEqual([]);
  });

  it('keeps the record when anything shows creation happened or may still happen', () => {
    const { ledgerPath } = tempLedger();
    const token = killedMidStart(ledgerPath, 'guarded');
    const clear = (ops: ContainerOwnershipOperations) =>
      clearCreationConfirmedAbsent({
        installId: INSTALL_ID,
        ledgerPath,
        containerName: token.containerName,
        operations: ops,
      });

    const cases: Array<[ContainerOwnershipOperations, RegExp]> = [
      [operations({ listRuntimeContainerNames: vi.fn(() => [token.containerName]) }), /runtime still lists/],
      [operations({ listBackingRuntimePids: vi.fn(() => [4242]) }), /backing runtime .* still running \(PID 4242\)/],
      [operations({ listCreationWrapperPids: vi.fn(() => [4343]) }), /run wrapper .* still running \(PID 4343\)/],
      [
        operations({
          listCreationWrapperPids: vi.fn(() => {
            throw new Error('pgrep unavailable');
          }),
        }),
        /creation-wrapper discovery failed: pgrep unavailable/,
      ],
      [
        operations({
          listRuntimeContainerNames: vi.fn(() => {
            throw new Error('runtime down');
          }),
        }),
        /runtime listing failed: runtime down/,
      ],
    ];
    for (const [ops, reason] of cases) {
      const result = clear(ops);
      expect(result.cleared).toBe(false);
      expect(result.errors.join('\n')).toMatch(reason);
      expect(ledgerNames(ledgerPath)).toEqual([token.containerName]);
    }

    writeReceipt(token);
    const confirmed = clear(operations());
    expect(confirmed.cleared).toBe(false);
    expect(confirmed.errors).toEqual([expect.stringMatching(/confirmed by cidfile-name/)]);
    expect(ledgerNames(ledgerPath)).toEqual([token.containerName]);
  });

  it('refuses records ordinary cleanup resolves, unknown names and other installations', () => {
    const { ledgerPath } = tempLedger();
    const notStarted = killedMidStart(ledgerPath, 'not-started');
    recordContainerSpawnNotStarted(INSTALL_ID, ledgerPath, notStarted);

    const ordinary = clearCreationConfirmedAbsent({
      installId: INSTALL_ID,
      ledgerPath,
      containerName: notStarted.containerName,
      operations: operations(),
    });
    expect(ordinary.cleared).toBe(false);
    expect(ordinary.errors).toEqual([expect.stringMatching(/ordinary cleanup can resolve/)]);

    const unknown = clearCreationConfirmedAbsent({
      installId: INSTALL_ID,
      ledgerPath,
      containerName: owned('never-recorded'),
      operations: operations(),
    });
    expect(unknown).toMatchObject({ cleared: false, record: null });
    expect(unknown.errors).toEqual([expect.stringMatching(/no record/)]);

    expect(() =>
      clearCreationConfirmedAbsent({
        installId: INSTALL_ID,
        ledgerPath,
        containerName: `${containerNamePrefix(OTHER_INSTALL_ID)}x`,
        operations: operations(),
      }),
    ).toThrow(/does not belong/);
    expect(ledgerNames(ledgerPath)).toEqual([notStarted.containerName]);
  });
});

describe('inspectContainerOwnership', () => {
  it('reports listing and ledger failures instead of treating them as empty', () => {
    const { ledgerPath } = tempLedger();
    fs.writeFileSync(ledgerPath, '{bad json');
    const snapshot = inspectContainerOwnership({
      installId: INSTALL_ID,
      ledgerPath,
      operations: operations({
        listRuntimeContainerNames: vi.fn(() => {
          throw new Error('runtime unavailable');
        }),
      }),
    });

    expect(snapshot.discoveryErrors).toEqual([
      'runtime listing failed: runtime unavailable',
      expect.stringContaining('ledger discovery failed:'),
    ]);
  });
});
