import type { WidgetTheme } from './constants.js';

export const MSG_IN = {
  SET_CONTENT: 'set-content',
  RUN_SCRIPTS: 'run-scripts',
  SET_THEME: 'set-theme',
  SET_STATE: 'set-state',
  APPLY_PATCH: 'apply-patch',
  AGENT_REQUEST_STATUS: 'agent-request-status',
} as const;

export const MSG_OUT = {
  SEND_PROMPT: 'send-prompt',
  OPEN_LINK: 'open-link',
  WIDGET_RESIZE: 'widget-resize',
  REQUEST_UPDATE: 'request-update',
  STATE_CHANGE: 'state-change',
  WIDGET_READY: 'widget-ready',
  WIDGET_RENDER_ERROR: 'widget-render-error',
} as const;

export type MsgInType = (typeof MSG_IN)[keyof typeof MSG_IN];
export type MsgOutType = (typeof MSG_OUT)[keyof typeof MSG_OUT];

export type SetContentPayload = { type: typeof MSG_IN.SET_CONTENT; html: string };
export type RunScriptsPayload = { type: typeof MSG_IN.RUN_SCRIPTS };
export type SetThemePayload = { type: typeof MSG_IN.SET_THEME; theme: WidgetTheme };
export type SetStatePayload = { type: typeof MSG_IN.SET_STATE; state: unknown; version: number };
export type ApplyPatchPayload = { type: typeof MSG_IN.APPLY_PATCH; patch: unknown[]; version: number };
export type AgentRequestStatusPayload = { type: typeof MSG_IN.AGENT_REQUEST_STATUS; status: 'idle' | 'pending' };
export type InboundMessage =
  | SetContentPayload
  | RunScriptsPayload
  | SetThemePayload
  | SetStatePayload
  | ApplyPatchPayload
  | AgentRequestStatusPayload;

export type SendPromptPayload = { type: typeof MSG_OUT.SEND_PROMPT; text: string };
export type OpenLinkPayload = { type: typeof MSG_OUT.OPEN_LINK; url: string };
export type WidgetResizePayload = { type: typeof MSG_OUT.WIDGET_RESIZE; height: number; width?: number };
export type RequestUpdatePayload = { type: typeof MSG_OUT.REQUEST_UPDATE; reason: string };
export type StateChangePayload = { type: typeof MSG_OUT.STATE_CHANGE; state: unknown; source: 'user' | 'auto' };
export type WidgetReadyPayload = { type: typeof MSG_OUT.WIDGET_READY };
export type WidgetRenderErrorPayload = { type: typeof MSG_OUT.WIDGET_RENDER_ERROR; message: string };
export type OutboundMessage =
  | SendPromptPayload
  | OpenLinkPayload
  | WidgetResizePayload
  | RequestUpdatePayload
  | StateChangePayload
  | WidgetReadyPayload
  | WidgetRenderErrorPayload;
