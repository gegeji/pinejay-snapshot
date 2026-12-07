import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { LoginSessions } from './session.js';
import { launchLinuxLogin } from './linux.js';
import { createLoginRoutes } from './routes.js';
import { saveClaudeLoginToken } from '../../shared/credentials/model-connections.js';
import { launchTerminal, terminalRunning } from './terminal.js';

export const serverLoginExtension = defineHostExtension({
  id: 'server-login',
  disabledWarning: 'server-login is disabled; a model login that expires cannot be renewed from the panel',
  setup(api) {
    const sessions = new LoginSessions((purpose) => {
      if (
        purpose === 'terminal' ||
        purpose === 'claude-code' ||
        purpose === 'claude-code-token' ||
        purpose === 'browser' ||
        purpose === 'claude-desktop'
      )
        return launchTerminal(purpose);
      if (api.settings.get('NANOCLAW_X_USER_DATA_DIR') && purpose === 'x')
        throw new Error('login_x_profile_configured');
      return launchLinuxLogin(
        purpose,
        api.settings.get('NANOCLAW_X_STORAGE_STATE'),
        api.settings.get('NANOCLAW_AI_EGRESS_PROXY'),
        saveClaudeLoginToken,
      );
    });
    const routes = createLoginRoutes(sessions);
    api.registerBoardRoute(routes);
    api.registerService({
      name: 'server-login',
      phase: 'listen',
      failure: 'degrade',
      start: async () => {
        if (await terminalRunning()) await sessions.start('terminal');
        if (await terminalRunning('browser')) await sessions.start('browser');
        if (await terminalRunning('claude-desktop')) await sessions.start('claude-desktop');
        return sessions;
      },
      stop: async () => {
        routes.closeStreams?.();
        await sessions.close();
      },
      stopTimeoutMs: 20_000,
    });
  },
});
