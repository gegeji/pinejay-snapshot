import {
  runningBuildContains,
  runningBuildContainsAsync,
  runningBuildKey,
  runningBuildLanding,
  runningBuildMatches,
} from '../workflow/running-build.js';
import type { HostInstall } from '../contracts/host-install.js';
import {
  DATA_DIR,
  getKnowledgeBaseMountScope,
  getMyKnowledgeBasePath,
  GROUPS_DIR,
  isRehearsalMode,
  RUNTIME_BOARD_BIND_HOST,
  RUNTIME_BOARD_PORT,
  TIMEZONE,
} from '../config.js';
import { getRunningPublicAccess } from '../runtime-board/public-access-settings.js';
import { curationRulesPath } from '../storage/config-files.js';
import { storageCredentialPath } from '../storage/roots-config.js';
import { resolveStoragePath, storageRoots } from '../storage/roots.js';

export const hostInstall: HostInstall = Object.freeze<HostInstall>({
  dataDir: DATA_DIR,
  groupsDir: GROUPS_DIR,
  timezone: TIMEZONE,
  storageRoots,
  storagePath: (root, relativePath) => resolveStoragePath(storageRoots(), root, relativePath),
  credentialPath: (fileName) => storageCredentialPath(fileName),
  curationRulesPath: () => curationRulesPath(),
  rehearsal: isRehearsalMode,
  runtimeBoard: Object.freeze({
    bindHost: RUNTIME_BOARD_BIND_HOST,
    port: RUNTIME_BOARD_PORT,
    get publicOrigin(): string {
      return getRunningPublicAccess()?.origin ?? '';
    },
  }),
  runningBuildContains: (revision) => runningBuildContains(process.cwd(), revision),
  runningBuildLanding: (revision) => runningBuildLanding(process.cwd(), revision),
  runningBuildMatches: (revisions) => runningBuildMatches(process.cwd(), revisions),
  runningBuildContainsAsync: (revision) => runningBuildContainsAsync(process.cwd(), revision),
  runningBuildKey: () => runningBuildKey(process.cwd()),
  knowledgeBasePath: getMyKnowledgeBasePath,
  knowledgeBaseMountScope: getKnowledgeBaseMountScope,
});
