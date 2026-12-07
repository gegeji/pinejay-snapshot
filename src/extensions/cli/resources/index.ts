import type { CliResource } from '../../../shared/contracts/cli-resource.js';
import { apiResource } from './api.js';
import { approvalsResource } from './approvals.js';
import { destinationsResource } from './destinations.js';
import { droppedMessagesResource } from './dropped-messages.js';
import { groupsResource } from './groups.js';
import { membersResource } from './members.js';
import { messagingGroupsResource } from './messaging-groups.js';
import { rolesResource } from './roles.js';
import { sessionsResource } from './sessions.js';
import { userDmsResource } from './user-dms.js';
import { usersResource } from './users.js';
import { wiringsResource } from './wirings.js';

export const cliResources: readonly CliResource[] = [
  groupsResource,
  apiResource,
  messagingGroupsResource,
  wiringsResource,
  usersResource,
  rolesResource,
  membersResource,
  destinationsResource,
  userDmsResource,
  droppedMessagesResource,
  approvalsResource,
  sessionsResource,
];
