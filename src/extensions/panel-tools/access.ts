export const PANEL_TOOLS_SWITCH = 'PANEL_TOOLS';
export const PANEL_TOOLS_ALL_GROUPS = 'PANEL_TOOLS_ALL_GROUPS';
export const PANEL_TOOLS_CONVERSATION_GROUPS = 'PANEL_TOOLS_CONVERSATION_GROUPS';

export interface PanelAccess {
  readonly caller: string;
  readonly allGroups: boolean;
  readonly conversations: boolean;
}

export type PanelSettingsReader = (key: string) => string | undefined;

function groupList(raw: string | undefined): ReadonlySet<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

export function panelToolsOff(settings: PanelSettingsReader): boolean {
  return (settings(PANEL_TOOLS_SWITCH) ?? '').trim().toLowerCase() === 'off';
}

export function panelAccess(caller: string, settings: PanelSettingsReader): PanelAccess {
  return {
    caller,
    allGroups: groupList(settings(PANEL_TOOLS_ALL_GROUPS)).has(caller),
    conversations: groupList(settings(PANEL_TOOLS_CONVERSATION_GROUPS)).has(caller),
  };
}

export class PanelForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PanelForbiddenError';
  }
}

export function groupFilter(access: PanelAccess, requested: string | undefined): string | undefined {
  if (access.allGroups) return requested;
  if (requested !== undefined && requested !== access.caller)
    throw new PanelForbiddenError('This agent group may read only its own group');
  return access.caller;
}

export function assertSessionReadable(access: PanelAccess, owner: string | null, part: 'metadata' | 'turns'): void {
  if (owner === access.caller) return;
  if (part === 'turns' ? access.conversations : access.allGroups) return;
  throw new PanelForbiddenError('Session not found in the groups this agent group may read');
}
