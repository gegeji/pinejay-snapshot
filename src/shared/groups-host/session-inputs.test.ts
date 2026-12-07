import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installInstructionFragments } from './claude-md-compose.js';
import { normalizeStoredGroupConfig } from './group-config-contract.js';
import { SESSION_INPUT_FILES, materializeSessionInputs, validateSessionInputs } from './session-inputs.js';

const GROUP = { id: 'g1', folder: 'g1-folder' };

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'session-inputs-test-'));
});

afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

function materialize(config = normalizeStoredGroupConfig({}), dir = directory) {
  return materializeSessionInputs({ group: GROUP, config, directory: dir });
}

describe('materializeSessionInputs', () => {
  it('writes the four generated inputs and nothing else', () => {
    materialize();
    expect(fs.readdirSync(directory).sort()).toEqual(
      [
        SESSION_INPUT_FILES.containerJson,
        SESSION_INPUT_FILES.fragments,
        SESSION_INPUT_FILES.instructions,
        SESSION_INPUT_FILES.mountInput,
      ].sort(),
    );
  });

  it('leaves extension instruction fragments out of the manifest and the composed body', () => {
    const baseline = materialize();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'session-inputs-test-f-'));
    installInstructionFragments([{ name: 'learned-rules', render: () => '## Learned\n' }]);
    try {
      const withFragment = materialize(normalizeStoredGroupConfig({}), other);
      const manifest = fs.readFileSync(path.join(other, SESSION_INPUT_FILES.fragments), 'utf8');
      expect(manifest).not.toContain('learned-rules');
      expect(fs.readFileSync(path.join(other, SESSION_INPUT_FILES.instructions), 'utf8')).not.toContain(
        'learned-rules',
      );
      expect(withFragment.files).toEqual(baseline.files);
    } finally {
      installInstructionFragments([]);
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('writes container.json exactly as the spawn path writes it', () => {
    const config = normalizeStoredGroupConfig({});
    materialize(config);
    const raw = fs.readFileSync(path.join(directory, SESSION_INPUT_FILES.containerJson), 'utf8');
    expect(raw).toBe(JSON.stringify(config, null, 2) + '\n');
  });

  it('is deterministic: the same config into two directories produces identical hashes', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'session-inputs-test-b-'));
    try {
      const a = materialize();
      const b = materialize(normalizeStoredGroupConfig({}), other);
      expect(b.files).toEqual(a.files);
      expect(validateSessionInputs(b).sha256).toBe(validateSessionInputs(a).sha256);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('changes the aggregate hash when the configuration changes', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'session-inputs-test-c-'));
    try {
      const a = validateSessionInputs(materialize()).sha256;
      const b = validateSessionInputs(materialize(normalizeStoredGroupConfig({ effort: 'high' }), other)).sha256;
      expect(b).not.toBe(a);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('records the declared mounts as the mount input', () => {
    const config = normalizeStoredGroupConfig({
      additionalMounts: [{ hostPath: '/tmp/x', containerPath: '/workspace/x', readonly: true }],
    });
    materialize(config);
    const raw = JSON.parse(fs.readFileSync(path.join(directory, SESSION_INPUT_FILES.mountInput), 'utf8')) as {
      additionalMounts: unknown[];
    };
    expect(raw.additionalMounts).toEqual(config.additionalMounts);
  });

  it('refuses a directory that does not exist rather than creating one', () => {
    const missing = path.join(directory, 'nope');
    expect(() => materialize(undefined, missing)).toThrow(/validation directory does not exist/);
    expect(fs.existsSync(missing)).toBe(false);
  });
});

describe('validateSessionInputs', () => {
  it('passes for untouched output', () => {
    expect(validateSessionInputs(materialize()).sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fails when a generated file was modified after it was written', () => {
    const materialization = materialize();
    fs.appendFileSync(path.join(directory, SESSION_INPUT_FILES.containerJson), ' ');
    expect(() => validateSessionInputs(materialization)).toThrow(/changed after write/);
  });

  it('fails when a generated file disappeared', () => {
    const materialization = materialize();
    fs.rmSync(path.join(directory, SESSION_INPUT_FILES.instructions));
    expect(() => validateSessionInputs(materialization)).toThrow(/is missing/);
  });

  it('refuses an empty materialization instead of reporting a hash of nothing', () => {
    expect(() => validateSessionInputs({ directory, files: {} })).toThrow(/no generated session inputs/);
  });
});
