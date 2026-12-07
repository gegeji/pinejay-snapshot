import { ACCESS_TOKEN_ENV, ACCESS_TOKEN_FILE, readAccessToken } from '../../extensions/development/authority-https.js';
import {
  readWorkAuthorityClientConfig,
  WORK_AUTHORITY_CLIENT_FILE,
  type WorkAuthorityClientConfig,
} from '../../extensions/development/store.js';
import { storageCredentialPath } from '../storage/roots-config.js';

export function cliAccessToken(env: NodeJS.ProcessEnv = process.env, home?: string): string | null {
  return readAccessToken({
    envValue: env[ACCESS_TOKEN_ENV],
    file: () => storageCredentialPath(ACCESS_TOKEN_FILE, home),
  });
}

export function cliMachineClient(home?: string): WorkAuthorityClientConfig | null {
  return readWorkAuthorityClientConfig(storageCredentialPath(WORK_AUTHORITY_CLIENT_FILE, home));
}
