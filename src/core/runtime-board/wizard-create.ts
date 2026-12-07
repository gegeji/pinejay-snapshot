import { isRuntimeChannel, RUNTIME_CHANNELS, type RuntimeChannel } from '../../shared/groups-host/runtime-routes.js';

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

const SAFE_FOLDER_RE = /^[a-z0-9][a-z0-9_-]*$/;

const MAX_NAME_LEN = 200;
const MAX_INSTRUCTIONS_LEN = 20000;

export interface WizardCreateInput {
  name: string;
  folder: string;
  channel: RuntimeChannel | null;
  outlet: string | null;
  effort: string | null;
  instructions: string | null;
}

export type WizardCreateValidation = { ok: true; value: WizardCreateInput } | { ok: false; error: string };

export function slugifyFolder(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'agent'
  );
}

export function validateWizardCreateInput(raw: unknown): WizardCreateValidation {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, error: 'config must be an object' };
  }
  const body = raw as Record<string, unknown>;

  const nameRaw = body.name;
  if (typeof nameRaw !== 'string' || nameRaw.trim().length === 0) {
    return { ok: false, error: 'name is required' };
  }
  const name = nameRaw.trim();
  if (name.length > MAX_NAME_LEN) {
    return { ok: false, error: `name too long (max ${MAX_NAME_LEN})` };
  }

  let folder: string;
  if (body.folder === undefined || body.folder === null || body.folder === '') {
    folder = slugifyFolder(name);
  } else if (typeof body.folder !== 'string') {
    return { ok: false, error: 'folder must be a string' };
  } else {
    folder = body.folder;
    if (!SAFE_FOLDER_RE.test(folder)) {
      return { ok: false, error: 'folder must be a safe path segment ([a-z0-9][a-z0-9_-]*)' };
    }
  }

  let channel: RuntimeChannel | null = null;
  if (body.channel !== undefined && body.channel !== null && body.channel !== '') {
    if (!isRuntimeChannel(body.channel)) {
      return { ok: false, error: `channel must be one of ${RUNTIME_CHANNELS.join('/')}` };
    }
    channel = body.channel;
  }
  let outlet: string | null = null;
  if (body.outlet !== undefined && body.outlet !== null && body.outlet !== '') {
    if (typeof body.outlet !== 'string') return { ok: false, error: 'outlet must be a string' };
    outlet = body.outlet.trim();
  }
  if (channel?.endsWith('-api-key') && !outlet) return { ok: false, error: `channel ${channel} needs an outlet` };
  if (outlet && !channel?.endsWith('-api-key'))
    return { ok: false, error: 'outlet is only valid on an api-key channel' };

  let effort: string | null = null;
  if (body.effort !== undefined && body.effort !== null && body.effort !== '') {
    if (typeof body.effort !== 'string' || !VALID_EFFORTS.has(body.effort)) {
      return { ok: false, error: `effort must be one of ${[...VALID_EFFORTS].join('/')}` };
    }
    effort = body.effort;
  }

  let instructions: string | null = null;
  if (body.instructions !== undefined && body.instructions !== null) {
    if (typeof body.instructions !== 'string') {
      return { ok: false, error: 'instructions must be a string' };
    }
    const trimmed = body.instructions.trim();
    if (trimmed.length > MAX_INSTRUCTIONS_LEN) {
      return { ok: false, error: `instructions too long (max ${MAX_INSTRUCTIONS_LEN})` };
    }
    instructions = trimmed.length > 0 ? trimmed : null;
  }

  return { ok: true, value: { name, folder, channel, outlet, effort, instructions } };
}

export function wizardCreateAuditSummary(value: WizardCreateInput): string {
  const bits = [`folder=${value.folder}`];
  if (value.channel) bits.push(`channel=${value.channel}`);
  if (value.outlet) bits.push(`outlet=${value.outlet}`);
  if (value.effort) bits.push(`effort=${value.effort}`);
  return `Create agent "${value.name}" (${bits.join(', ')}).`;
}
