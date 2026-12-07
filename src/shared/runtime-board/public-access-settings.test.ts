import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from '../db/connection.js';
import { getActiveSettings, getCategoryReaderMode } from '../config-store/installation-config-revisions.js';

const config = vi.hoisted(() => ({ origin: '', port: '', rehearsal: false }));
vi.mock('../config.js', () => ({
  get DASHBOARD_PUBLIC_ORIGIN() {
    return config.origin;
  },
  get DASHBOARD_PUBLIC_PORT() {
    return config.port;
  },
  isRehearsalMode: () => config.rehearsal,
  RUNTIME_BOARD_PORT: 3010,
}));

import {
  readPublicAccessRaw,
  readPublicAccessState,
  setRunningPublicAccess,
  storePublicAccess,
  validatePublicAccessInput,
} from './public-access-settings.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';

beforeEach(() => {
  config.origin = '';
  config.port = '';
  config.rehearsal = false;
  setRunningPublicAccess(null);
  initMigratedTestDb();
});
afterEach(() => closeDb());

describe('validatePublicAccessInput', () => {
  it('normalizes a trailing slash and the host case, and accepts a port as text or number', () => {
    expect(validatePublicAccessInput(' https://Panel.Example.com/ ', '3011', 3010)).toEqual({
      ok: true,
      value: { origin: 'https://panel.example.com', port: 3011 },
    });
    expect(validatePublicAccessInput('https://panel.example.com:8443', 3011, 3010)).toMatchObject({ ok: true });
  });

  it.each([
    ['', 3011, 'origin_invalid'],
    ['panel.example.com', 3011, 'origin_invalid'],
    ['http://panel.example.com', 3011, 'origin_not_https'],
    ['https://panel.example.com/a', 3011, 'origin_not_bare'],
    ['https://panel.example.com?x=1', 3011, 'origin_not_bare'],
    ['https://user:pw@panel.example.com', 3011, 'origin_not_bare'],
    ['https://localhost', 3011, 'origin_host_invalid'],
    ['https://panel', 3011, 'origin_host_invalid'],
    ['https://10.0.0.5', 3011, 'origin_host_invalid'],
    ['https://panel.example.com', 0, 'port_invalid'],
    ['https://panel.example.com', 65536, 'port_invalid'],
    ['https://panel.example.com', '30x1', 'port_invalid'],
    ['https://panel.example.com', 3010, 'port_conflict'],
  ])('rejects %j / %j as %s', (origin, port, error) => {
    expect(validatePublicAccessInput(origin, port, 3010)).toEqual({ ok: false, error });
  });
});

describe('stored public access', () => {
  const value = { origin: 'https://panel.example.com', port: 3011 };

  it('is stored as an active installation revision that the next start reads, merged with other settings', () => {
    storePublicAccess(value, 'operator', 'op-store-1');
    expect(getActiveSettings()).toEqual({
      NANOCLAW_DASHBOARD_PUBLIC_ORIGIN: value.origin,
      NANOCLAW_DASHBOARD_PUBLIC_PORT: '3011',
    });
    expect(getCategoryReaderMode('access')).toBe('revision');
    expect(readPublicAccessRaw()).toEqual({ origin: value.origin, port: '3011' });
    storePublicAccess({ origin: 'https://other.example.com', port: 3012 }, 'operator', 'op-store-2');
    expect(readPublicAccessRaw()).toEqual({ origin: 'https://other.example.com', port: '3012' });
  });

  it('reads as disabled, then pending after a save, then enabled once the listener runs with the values', () => {
    expect(readPublicAccessState()).toMatchObject({ status: 'disabled', configured: null, running: null });
    storePublicAccess(value, 'operator', 'op-state');
    expect(readPublicAccessState()).toMatchObject({ status: 'pending', configured: value, running: null });
    setRunningPublicAccess(value);
    expect(readPublicAccessState()).toMatchObject({ status: 'enabled', configured: value, running: value });
  });

  it('lets the environment win and reports it, so the panel leaves such a listener alone', () => {
    storePublicAccess(value, 'operator', 'op-env');
    config.origin = 'https://env.example.com';
    config.port = '3099';
    expect(readPublicAccessRaw()).toEqual({ origin: 'https://env.example.com', port: '3099' });
    expect(readPublicAccessState()).toMatchObject({ fromEnvironment: true });
  });

  it('never reads stored values in a rehearsal', () => {
    storePublicAccess(value, 'operator', 'op-rehearsal');
    config.rehearsal = true;
    expect(readPublicAccessRaw()).toEqual({ origin: '', port: '' });
    expect(readPublicAccessState()).toMatchObject({ status: 'disabled', rehearsal: true });
  });

  it('treats an unusable stored pair as not configured', () => {
    storePublicAccess({ origin: 'https://panel.example.com', port: 3010 }, 'operator', 'op-bad');
    expect(readPublicAccessState()).toMatchObject({ status: 'disabled', configured: null });
  });
});
