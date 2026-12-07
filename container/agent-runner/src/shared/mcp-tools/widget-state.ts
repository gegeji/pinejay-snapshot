import { widgetWriteHeaders, widgetBaseUrl } from './widget-client.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

const WIDGET_ID_RE = /^widget_[0-9a-f]{32}$/;

const widgetIdParam = z.string().describe('The widget_<...> id returned by widgetRenderer.');

const getWidgetStateInput = z.object({ widgetId: widgetIdParam });
const updateWidgetStateInput = z.object({
  widgetId: widgetIdParam,
  state: z.record(z.string(), z.unknown()).describe('The full new semantic state object the widget should project.'),
});

export type GetWidgetStateInput = z.infer<typeof getWidgetStateInput>;
export type UpdateWidgetStateInput = z.infer<typeof updateWidgetStateInput>;

export async function handleGetWidgetState(input: GetWidgetStateInput): Promise<ReturnType<typeof ok>> {
  if (!WIDGET_ID_RE.test(input.widgetId)) return err('widgetId must be a widget_<32 hex> id');
  const base = widgetBaseUrl();
  try {
    const r = await fetch(`${base}/api/widgets/${input.widgetId}/state`, { headers: widgetWriteHeaders() });
    if (r.status === 404) return err(`widget ${input.widgetId} not found`);
    if (!r.ok) return err(`host GET state returned ${r.status}`);
    const body = (await r.json()) as { state: unknown; version: number };
    return ok(JSON.stringify(body));
  } catch (e) {
    return err(`host widget service unreachable: ${(e as Error).message}`);
  }
}

export async function handleUpdateWidgetState(input: UpdateWidgetStateInput): Promise<ReturnType<typeof ok>> {
  if (!WIDGET_ID_RE.test(input.widgetId)) return err('widgetId must be a widget_<32 hex> id');
  if (input.state === undefined) return err('state is required (the full new widget state object)');
  const base = widgetBaseUrl();
  try {
    const r = await fetch(`${base}/api/widgets/${input.widgetId}/state`, {
      method: 'PUT',
      headers: widgetWriteHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ state: input.state }),
    });
    if (r.status === 404) return err(`widget ${input.widgetId} not found`);
    if (!r.ok) return err(`host PUT state returned ${r.status}`);
    const body = (await r.json()) as { version: number };
    return ok(
      `Widget ${input.widgetId} state updated (version ${body.version}). The live surface will re-render; screenshot it to capture the new view.`,
    );
  } catch (e) {
    return err(`host widget service unreachable: ${(e as Error).message}`);
  }
}

const getWidgetStateTool = defineTool({
  name: 'get_widget_state',
  description: `Read the current semantic state of a stateful interactive widget you created (the JSON the widget projects into its UI — e.g. {"xRange":10} for a function plot). Returns {state, version}. Use before update_widget_state when you need to modify part of the state, or to see what a user changed via the widget's controls.`,
  input: getWidgetStateInput,
  handler: async (input) => handleGetWidgetState(input),
});

export const updateWidgetStateTool = defineTool({
  name: 'update_widget_state',
  description: `Re-drive a stateful interactive widget by pushing its full new state. The live surface (and any open viewer) re-renders immediately; then screenshot it (agent-browser) to deliver the new view into chat. Only works on widgets authored to be stateful (they read the 'nanoclaw:state' event — see the widget-author SKILL). 'state' is the complete new state object, not a patch. Example: update_widget_state({ widgetId, state: { xRange: 30 } }) moves a y=x² plot to x∈[−30,30].`,
  input: updateWidgetStateInput,
  handler: async (input) => handleUpdateWidgetState(input),
});

registerModuleTools('widget-state', 'widget', [getWidgetStateTool, updateWidgetStateTool]);

export const widgetStateToolDefs = [getWidgetStateTool, updateWidgetStateTool];
