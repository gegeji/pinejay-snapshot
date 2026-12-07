import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const mockSetGroupInstructions = vi.fn();
vi.mock('../../../shared/config-history/service.js', () => ({
  snapshotInstructions: vi.fn(),
  setGroupInstructions: (...args: unknown[]) => mockSetGroupInstructions(...args),
}));
vi.mock('../../../shared/db/connection.js', () => ({ getDb: vi.fn(), hasTable: vi.fn().mockReturnValue(false) }));

import { dispatch } from '../../../core/cli/dispatch.js';
import { installCliRegistry } from '../../../core/cli/registry.js';
import { groupsResource } from './groups.js';

installCliRegistry({ resources: [groupsResource] });

const tmpDirs: string[] = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function textFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-instr-set-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'persona.md');
  fs.writeFileSync(file, content);
  return file;
}

describe('groups instructions-set', () => {
  it('writes the local file for the operator', async () => {
    mockSetGroupInstructions.mockReturnValue({ groupId: 'soul_agent' });
    const resp = await dispatch(
      { id: '1', command: 'groups-instructions-set', args: { id: 'soul_agent', file: textFile('persona\n') } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(true);
    expect(mockSetGroupInstructions).toHaveBeenCalledWith('soul_agent', 'local', 'persona\n');
  });

  it('writes the static file with --static', async () => {
    mockSetGroupInstructions.mockReturnValue({});
    await dispatch(
      {
        id: '1',
        command: 'groups-instructions-set',
        args: { id: 'soul_agent', file: textFile('fixed\n'), static: true },
      },
      { caller: 'host' },
    );
    expect(mockSetGroupInstructions).toHaveBeenCalledWith('soul_agent', 'static', 'fixed\n');
  });

  it('refuses a request that came back from an agent approval', async () => {
    const resp = await dispatch(
      {
        id: '1',
        command: 'groups-instructions-set',
        args: { id: 'soul_agent', file: textFile('x\n'), _origin_session_id: 'sess-agent' },
      },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(false);
    expect(mockSetGroupInstructions).not.toHaveBeenCalled();
  });

  it('refuses an empty file', async () => {
    const resp = await dispatch(
      { id: '1', command: 'groups-instructions-set', args: { id: 'soul_agent', file: textFile('  \n') } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(false);
    expect(mockSetGroupInstructions).not.toHaveBeenCalled();
  });
});
