import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration105AddContainerMcpTools: Migration = {
  version: 105,
  name: 'container-config-mcp-tools',
  up(db: Database.Database) {
    const columns = db.prepare(`PRAGMA table_info(container_configs)`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'mcp_tools')) {
      db.exec(`ALTER TABLE container_configs ADD COLUMN mcp_tools TEXT`);
    }
  },
};
