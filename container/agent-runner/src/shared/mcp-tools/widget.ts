import type { CallToolResult } from '@modelcontextprotocol/server';

import { newId } from '@shared/ids.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';
import {
  createWidget,
  parseHostError,
  SOFT_WIDGET_REJECTION_CODES,
  widgetWriteHeaders,
  widgetBaseUrl,
} from './widget-client.js';
import { type WidgetArtifactKind, WIDGET_ARTIFACT_KINDS, wrapWidgetContractHtml } from './widget-contract.js';

const widgetInput = z.object({
  html: z.string(),
  isStreaming: z.boolean(),
  artifactKind: z
    .enum(WIDGET_ARTIFACT_KINDS)
    .describe(
      'Semantic artifact class. The Host assigns its canonical style; infographic, diagram, art and interactive need a ruled directionId.',
    ),
  title: z.string().max(200).optional(),
  description: z
    .string()
    .max(1000)
    .describe('Caption shown in the widget history gallery (not in chat). One sentence on what this shows.'),
  initialState: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Complete initial semantic state for a stateful widget. Persisted atomically before the first viewer opens.',
    ),
  theme: z.enum(['light', 'dark']).optional(),
  directionId: z
    .string()
    .optional()
    .describe('The directionId whose design case choose_widget_direction submit returned ruled; first call only.'),
  replacesWidgetId: z
    .string()
    .optional()
    .describe(
      "To rewrite a published widget (corrected copy or content), its widget_<...> id; first call only. Without a new directionId the rewrite keeps that widget's style set and ruled design case.",
    ),
});

type WidgetInput = z.infer<typeof widgetInput>;

const widgetByToolUse = new Map<string, { id: string; artifactKind: WidgetArtifactKind; directed: boolean }>();

export function resetWidgetToolStateForTests(): void {
  widgetByToolUse.clear();
}

export async function handleWidgetTool(input: WidgetInput, ctx: { toolUseId?: string }): Promise<CallToolResult> {
  const base = widgetBaseUrl();
  const agentGroupId = process.env.NANOCLAW_AGENT_GROUP_ID;
  const sessionId = process.env.NANOCLAW_SESSION_ID;
  if (!agentGroupId) return err('NANOCLAW_AGENT_GROUP_ID not set');

  const toolUseId = ctx.toolUseId ?? `__no_correlation_${newId('tuid')}`;

  const existing = widgetByToolUse.get(toolUseId);
  const directed = existing ? existing.directed : input.artifactKind === 'infographic';
  const contractedHtml = wrapWidgetContractHtml(input.html, input.artifactKind, { directed });

  try {
    if (!existing) {
      const created = await createWidget(base, agentGroupId, sessionId, { ...input, html: contractedHtml });
      if ('error' in created) {
        if (created.code && SOFT_WIDGET_REJECTION_CODES.has(created.code)) {
          return ok(`Widget draft rejected: ${created.error} Revise the HTML and call widgetRenderer again.`);
        }
        return err(created.error);
      }
      widgetByToolUse.set(toolUseId, { id: created.id, artifactKind: input.artifactKind, directed });
      if (input.isStreaming) return ok(`Widget ${created.id} created at ${created.url}, streaming...`);
      widgetByToolUse.delete(toolUseId);
      return ok(
        `Widget ${created.id} draft complete at ${created.url}. It is NOT published. ` +
          `Inspect and revise it if useful, then call request_independent_widget_review and publish_reviewed_widget.`,
      );
    }

    if (existing.artifactKind !== input.artifactKind) {
      return err(`Widget artifact kind cannot change from ${existing.artifactKind} to ${input.artifactKind}.`);
    }
    const r = await fetch(`${base}/api/widgets/${existing.id}`, {
      method: 'PATCH',
      headers: widgetWriteHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ html: contractedHtml }),
    });
    if (r.status === 409) {
      return ok(`Widget ${existing.id} already finalized; PATCH no-op`);
    }
    if (!r.ok) {
      const parsed = await parseHostError(r);
      const message = parsed?.message ?? `host PATCH returned ${r.status}`;
      if (parsed?.code && SOFT_WIDGET_REJECTION_CODES.has(parsed.code)) {
        return ok(`Widget ${existing.id} revision rejected: ${message} Revise the HTML and call widgetRenderer again.`);
      }
      return err(message);
    }
    if (input.isStreaming) return ok(`patched`);
    widgetByToolUse.delete(toolUseId);
    return ok(
      `Widget ${existing.id} draft complete. It is NOT published. ` +
        `Inspect and revise it if useful, then call request_independent_widget_review and publish_reviewed_widget.`,
    );
  } catch (e) {
    return err(`host widget service unreachable: ${(e as Error).message}`);
  }
}

const tool = defineTool({
  name: 'widgetRenderer',
  description: `Render interactive HTML/SVG visualizations in a sandboxed iframe with
streaming support. Use for: timelines, diagrams, charts, interactive
mockups, data visualizations, and Mapbox maps.

Output remains a draft until independent screenshot review passes. After
authoring, inspect and revise the draft if useful, then call
request_independent_widget_review. A separate ephemeral read-only Agent judges
design / information accuracy / aesthetics; the author cannot submit its own
verdict. Revise and request another review if needed, then call
publish_reviewed_widget. Only that final tool delivers the PNG + link to chat.
Do not write "self-review", "self-approved", "independent review passed", or
equivalent approval claims inside authored widget content. The widget may show
concrete production checks or source evidence, but only the host-owned review
panel may present the independent publication verdict.

Stream HTML in chunks for live rendering; set isStreaming: false on the
final chunk to mark the draft complete (not publish it). Use inline styles;
a <style> block only for the :root palette and @keyframes. Click
handlers can call window.sendPrompt('text') to trigger a follow-up agent
turn. Render every formula and mathematical superscript/subscript from TeX
with MathJax; never approximate math with HTML <sup>/<sub>, Unicode
superscript/subscript glyphs, or plain text. For the pinned setup and other
detailed authoring patterns, invoke the widget-author skill via the Skill tool.

	For a stateful widget, ALWAYS pass the complete 'initialState' on the first
call. User controls publish through window.nanoclawSetState and later agent
turns use get_widget_state/update_widget_state; initialState makes persistence
real before any browser opens.

For a Mapbox widget, stream the COMPLETE final draft with isStreaming:true.
Call verify_map_markers for every labelled marker. Every route line must come
from get_osm_route_geometry, live in initialState.routes, render directly from
that state, and pass verify_map_routes. Route maps additionally require both a
map-overview and a map-detail screenshot (detail zoom >= overview + 2) over the
same route content before publish_reviewed_widget succeeds.
Every geographic route visualization, including official raster maps, must put
data-nanoclaw-route-map on its root and persist numeric zoom state; the same
overview/detail screenshot gate applies even when Mapbox is not used. The two
captures must visibly differ in rendered map scale; changing only zoom metadata
or labels while producing identical pixels is rejected.

	ALWAYS pass a 'description' — one human-readable sentence naming what the
widget shows. It is the caption under the widget in the history gallery
(史库面板「可视化」tab); without it past widgets are unidentifiable. It is
NOT shown in chat, so write it for someone browsing the gallery later, in
	the user's language.

	For a new infographic, diagram, art or interactive widget, FIRST call
	choose_widget_direction (draw a style set, submit the design case, read the
	ruling) and pass the ruled 'directionId' on the first call; the Host rejects
	these kinds without one. Chart, mockup and map widgets need none. Build to the
	drawn set's spec and the ruling: copy its :root palette and font links, keep
	data-nanoclaw-paper="fixed", vary only the drawn variable.

	To change the text or content of a widget that is already published, make a
	rewrite: call widgetRenderer with 'replacesWidgetId' set to the published
	widget, then review and publish it as usual. Publishing the rewrite makes the
	old widget's link open the rewrite, lists only the rewrite in the gallery and
	takes the old image out of the chat. The old widget stays unchanged until the
	rewrite is published. Semantic state alone can still change with
	update_widget_state without a rewrite. Only when the user explicitly asks to
	withdraw or delete a published widget, call withdraw_published_widget.

	ALWAYS pass 'artifactKind'. The Host supplies and enforces the canonical style
	for that kind. An infographic made to a style set takes its composition from the set.
	Infographics may not use raster images or canvas because all copy must remain
	selectable. Repeated rounded cards, false artifact-kind declarations, and the
	frozen alma-container grammar are rejected during create, revision, independent
	review, and publish.`,
  input: widgetInput,
  handler: async (input, ctx) => handleWidgetTool(input, { toolUseId: ctx.toolUseId }),
});

registerModuleTools('widget', 'widget', [tool]);

export const widgetToolDef = tool;
