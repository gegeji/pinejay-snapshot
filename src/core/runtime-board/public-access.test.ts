import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';

const config = vi.hoisted(() => ({ origin: '', port: '' }));
vi.mock('../../shared/config.js', () => ({
  get DASHBOARD_PUBLIC_ORIGIN() {
    return config.origin;
  },
  get DASHBOARD_PUBLIC_PORT() {
    return config.port;
  },
  isRehearsalMode: () => false,
  RUNTIME_BOARD_PORT: 3010,
}));

import { resolveConfiguredPublicListener, resolveStartupPublicListener } from './public-access.js';
import {
  getRunningPublicAccess,
  setRunningPublicAccess,
  storePublicAccess,
} from '../../shared/runtime-board/public-access-settings.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

beforeEach(() => {
  config.origin = '';
  config.port = '';
  setRunningPublicAccess(null);
  initMigratedTestDb();
});
afterEach(() => closeDb());

describe('configured public listener', () => {
  it('is none with nothing set, then follows the saved pair, and the environment wins', () => {
    expect(resolveConfiguredPublicListener(3010)).toBeNull();
    storePublicAccess({ origin: 'https://panel.example.com', port: 3011 }, 'operator', 'op-1');
    expect(resolveConfiguredPublicListener(3010)).toMatchObject({
      origin: new URL('https://panel.example.com'),
      port: 3011,
    });
    config.origin = 'https://env.example.com';
    config.port = '3099';
    expect(resolveConfiguredPublicListener(3010)).toMatchObject({ port: 3099 });
  });

  it('records what the start bound as the running listener, and tools resolving it do not', () => {
    storePublicAccess({ origin: 'https://panel.example.com', port: 3011 }, 'operator', 'op-2');
    resolveConfiguredPublicListener(3010);
    expect(getRunningPublicAccess()).toBeNull();
    resolveStartupPublicListener(3010);
    expect(getRunningPublicAccess()).toEqual({ origin: 'https://panel.example.com', port: 3011 });
  });
});
