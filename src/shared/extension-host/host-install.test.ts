import { afterEach, describe, expect, it } from 'vitest';

import { hostInstall } from './host-install.js';
import { setRunningPublicAccess } from '../runtime-board/public-access-settings.js';

afterEach(() => setRunningPublicAccess(null));

describe('hostInstall.runtimeBoard.publicOrigin', () => {
  it('is empty until a public listener is running, so a saved but unstarted value yields no links', () => {
    expect(hostInstall.runtimeBoard.publicOrigin).toBe('');
    setRunningPublicAccess({ origin: 'https://panel.example.com', port: 3011 });
    expect(hostInstall.runtimeBoard.publicOrigin).toBe('https://panel.example.com');
    setRunningPublicAccess(null);
    expect(hostInstall.runtimeBoard.publicOrigin).toBe('');
  });
});
