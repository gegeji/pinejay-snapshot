import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration082CopyGroupProviderToContainerConfigs: Migration = {
  version: 82,
  name: 'provider-column-convergence',
  up(db: Database.Database) {
    db.exec(`
      UPDATE container_configs
         SET provider = (
               SELECT LOWER(g.agent_provider)
                 FROM agent_groups g
                WHERE g.id = container_configs.agent_group_id
             ),
             updated_at = updated_at
       WHERE EXISTS (
               SELECT 1
                 FROM agent_groups g
                WHERE g.id = container_configs.agent_group_id
                  AND g.agent_provider IS NOT NULL
                  AND g.agent_provider <> ''
                  AND LOWER(g.agent_provider) IS NOT LOWER(COALESCE(container_configs.provider, ''))
             )
    `);
    db.exec(`
      UPDATE sessions
         SET agent_provider = NULL
       WHERE agent_provider IS NOT NULL
         AND agent_provider <> ''
         AND EXISTS (
               SELECT 1
                 FROM agent_groups g
                WHERE g.id = sessions.agent_group_id
                  AND g.agent_provider IS NOT NULL
                  AND g.agent_provider <> ''
                  AND LOWER(g.agent_provider) IS NOT LOWER(sessions.agent_provider)
             )
    `);
  },
};
