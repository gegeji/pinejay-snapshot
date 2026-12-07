import { hasAdminPrivilege } from './db/user-roles.js';

export function namespaceClicker(channelType: string, rawUserId: string | null): string | null {
  return rawUserId ? (rawUserId.includes(':') ? rawUserId : `${channelType}:${rawUserId}`) : null;
}

export function isAuthorizedApprover(
  clickerId: string | null,
  approverUserId: string,
  agentGroupId: string | null,
): boolean {
  if (clickerId === null) return false;
  if (clickerId === approverUserId) return true;
  return agentGroupId !== null && hasAdminPrivilege(clickerId, agentGroupId);
}
