import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { capabilityUnavailableMessage, type CapabilityName } from '@shared/capabilities.js';

import { isCapabilityAvailable } from './capabilities.js';

export function initializeDeploymentCapabilities(env: NodeJS.ProcessEnv = process.env): string {
  const unavailable = (['browser', 'x_scrape'] as CapabilityName[]).filter(
    (capability) => !isCapabilityAvailable(capability, env),
  );

  if (unavailable.includes('browser')) {
    const directory = path.join(os.tmpdir(), 'nanoclaw-unavailable-bin');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'agent-browser'),
      `#!/bin/sh\nprintf '%s\\n' '${capabilityUnavailableMessage('browser')}' >&2\nexit 69\n`,
      { mode: 0o755 },
    );
    env.PATH = [directory, ...(env.PATH ?? '').split(path.delimiter).filter((entry) => entry !== directory)].join(
      path.delimiter,
    );
  }

  if (unavailable.length === 0) return '';
  return [
    'Deployment capabilities:',
    ...unavailable.map(capabilityUnavailableMessage),
    'Explain these deployment limitations before attempting a dependent tool. Do not retry through another browser, local application, or undeclared fallback. Other capabilities remain available.',
  ].join('\n');
}
