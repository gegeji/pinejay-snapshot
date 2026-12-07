import type { CallToolResult } from '@modelcontextprotocol/server';
import { registerModuleTools } from './server.js';
import { widgetWriteHeaders, widgetBaseUrl } from './widget-client.js';
import { z } from 'zod';
import { defineTool, describeInputIssues, err, ok } from './types.js';

const position = z.array(z.number()).length(2);

const geometry = z.xor([
  z.strictObject({
    type: z.literal('LineString'),
    coordinates: z.array(position).min(2),
  }),
  z.strictObject({
    type: z.literal('MultiLineString'),
    coordinates: z.array(z.array(position).min(2)).min(1),
  }),
]);

const routeClaim = z.strictObject({
  routeId: z.string().min(1),
  intendedName: z.string().min(1),
  aliases: z.array(z.string()).optional(),
  geometry,
  crs: z.enum(['WGS-84']),
  countryCode: z.string().regex(/^[A-Za-z]{2}$/),
  sourceKind: z.enum(['osm-relation']),
  sourceId: z.int().min(1),
  sourceUrl: z.string().regex(/^https:\/\/www\.openstreetmap\.org\/relation\/[1-9][0-9]*$/),
  maxDeviationM: z
    .number()
    .min(50)
    .max(300)
    .default(250)
    .describe(
      'Trusted-source corridor width in metres. Keep the default unless a documented cartographic simplification needs a narrower or wider corridor.',
    ),
});

const getOsmRouteGeometryInput = z.strictObject({
  sourceId: z.int().min(1).describe('OpenStreetMap relation id.'),
  simplifyToleranceM: z.number().min(0).max(50).default(15),
});

const verifyMapRoutesInput = z.strictObject({
  widgetId: z.string().regex(/^widget_[0-9a-f]{32}$/),
  claims: z.array(routeClaim).min(1).max(50),
});

type GetOsmRouteGeometryInput = z.input<typeof getOsmRouteGeometryInput>;
type VerifyMapRoutesInput = z.input<typeof verifyMapRoutesInput>;

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

const hostRefusal = z.object({ error: z.object({ message: z.string() }) });

function refusalMessage(body: unknown, fallback: string): string {
  const refusal = hostRefusal.safeParse(body);
  return refusal.success ? refusal.data.error.message : fallback;
}

const routeVerificationReply = z.looseObject({
  status: z.string(),
  htmlRevision: z.number(),
  stateVersion: z.number(),
});

export async function handleGetOsmRouteGeometry(input: GetOsmRouteGeometryInput): Promise<CallToolResult> {
  try {
    const response = await fetch(`${widgetBaseUrl()}/api/map-sources/osm-route`, {
      method: 'POST',
      headers: widgetWriteHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(input),
    });
    const body = await readJson(response);
    if (!response.ok) return err(refusalMessage(body, `host OSM route resolver returned ${response.status}`));
    return ok(
      `Resolved OSM relation ${input.sourceId}. Use this geometry as the authored route reference and persist ` +
        `the source metadata in state.routes. Reasonable simplification or partial coverage is allowed, but do not ` +
        `invent unsupported shortcuts. Render from window.nanoclawState().routes, then call verify_map_routes.\n${JSON.stringify(body)}`,
    );
  } catch (error) {
    return err(`host OSM route resolver unreachable: ${(error as Error).message}`);
  }
}

export async function handleVerifyMapRoutes(input: VerifyMapRoutesInput): Promise<CallToolResult> {
  try {
    const response = await fetch(`${widgetBaseUrl()}/api/widgets/${input.widgetId}/verify-map-routes`, {
      method: 'POST',
      headers: widgetWriteHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ claims: input.claims }),
    });
    const body = await readJson(response);
    if (!response.ok) return err(refusalMessage(body, `host route verifier returned ${response.status}`));
    const reply = routeVerificationReply.safeParse(body);
    if (!reply.success) {
      return err(`host route verifier sent an unexpected reply: ${describeInputIssues(reply.error.issues)}`);
    }
    const { status, htmlRevision, stateVersion } = reply.data;
    const prefix = status === 'pass' ? 'Map route verification passed' : `Map route verification ${status}`;
    return ok(`${prefix} for HTML revision ${htmlRevision}, state version ${stateVersion}.\n${JSON.stringify(body)}`);
  } catch (error) {
    return err(`host route verifier unreachable: ${(error as Error).message}`);
  }
}

const getOsmRouteGeometry = defineTool({
  name: 'get_osm_route_geometry',
  description:
    'Fetch complete source geometry for one OpenStreetMap route relation as the reference for an Agent-authored route. Reasonable simplification or partial coverage is allowed, but never invent unsupported shortcuts.',
  input: getOsmRouteGeometryInput,
  handler: async (input) => handleGetOsmRouteGeometry(input),
});

const verifyMapRoutes = defineTool({
  name: 'verify_map_routes',
  description:
    'Independently re-fetch and verify every route line in a streaming map. Hard-fails wrong source/name and authored segment samples outside the trusted route corridor; point density, length difference, and partial source coverage are non-blocking warnings. A failing or unavailable receipt blocks publishing.',
  input: verifyMapRoutesInput,
  handler: async (input) => handleVerifyMapRoutes(input),
});

const tools = [getOsmRouteGeometry, verifyMapRoutes];

registerModuleTools('map-route-verification', 'widget', tools);
export const getOsmRouteGeometryToolDef = tools[0];
export const verifyMapRoutesToolDef = tools[1];
