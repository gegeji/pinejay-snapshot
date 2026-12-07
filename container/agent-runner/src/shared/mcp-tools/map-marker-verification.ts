import type { CallToolResult } from '@modelcontextprotocol/server';
import { registerModuleTools } from './server.js';
import { widgetWriteHeaders, widgetBaseUrl } from './widget-client.js';
import { z } from 'zod';
import { defineTool, err, ok } from './types.js';

const markerClaim = z.strictObject({
  placeId: z.string().min(1),
  intendedName: z.string().min(1),
  aliases: z.array(z.string()).optional(),
  longitude: z.number().min(-180).max(180),
  latitude: z.number().min(-90).max(90),
  crs: z.enum(['WGS-84']),
  countryCode: z.string().regex(/^[A-Za-z]{2}$/),
  sourceUrl: z.string().min(1),
  sourceLongitude: z.number().min(-180).max(180).optional(),
  sourceLatitude: z.number().min(-90).max(90).optional(),
  sourceCrs: z.enum(['WGS-84']).optional(),
  sourceAccuracyM: z.number().positive().optional(),
  locationToleranceM: z.number().positive().optional(),
  expectedReferentClass: z.enum(['land', 'coastal', 'marine']).optional(),
});

const verifyMapMarkersInput = z.strictObject({
  widgetId: z.string().regex(/^widget_[0-9a-f]{32}$/),
  claims: z.array(markerClaim).min(1).max(200),
});

type VerifyMapMarkersInput = z.infer<typeof verifyMapMarkersInput>;

export async function handleVerifyMapMarkers(input: VerifyMapMarkersInput): Promise<CallToolResult> {
  try {
    const response = await fetch(`${widgetBaseUrl()}/api/widgets/${input.widgetId}/verify-map-markers`, {
      method: 'POST',
      headers: widgetWriteHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ claims: input.claims }),
    });
    const body = (await response.json()) as {
      status?: 'pass' | 'fail' | 'cannot-determine';
      error?: { message?: string };
      checks?: unknown[];
      htmlRevision?: number;
      stateVersion?: number;
    };
    if (!response.ok) return err(body.error?.message ?? `host map verifier returned ${response.status}`);
    const prefix =
      body.status === 'pass'
        ? 'Map marker verification passed'
        : `Map marker verification ${body.status ?? 'cannot-determine'}`;
    return ok(
      `${prefix} for HTML revision ${body.htmlRevision}, state version ${body.stateVersion}.\n${JSON.stringify(body)}`,
    );
  } catch (error) {
    return err(`host map verifier unreachable: ${(error as Error).message}`);
  }
}

const tool = defineTool({
  name: 'verify_map_markers',
  description: `Verify every labelled marker in a streaming Mapbox widget before finalization.
The host independently selects Amap for mainland-China claims (with exactly-once
WGS-84/GCJ-02 conversion) or Nominatim for global WGS-84 claims, then returns and
stores pass/fail/cannot-determine evidence tied to the current HTML revision and
semantic state version.

Call this only after the complete map HTML has been streamed and complete semantic
state is persisted. Include every labelled marker. A fail means correct geometry
without weakening the original claim, stream the revision, and run this tool again.
Cannot-determine is terminal for automatic correction: report the missing oracle;
do not guess or publish the map as reviewed. A passing marker receipt is still
followed by inspect_widget_screenshot + the three-dimension visual review before
publish_reviewed_widget. When the cited source publishes a
precise point, include sourceLongitude/sourceLatitude/sourceCrs so provider lookup
confirms the exact name while distance is measured against the cited point.`,
  input: verifyMapMarkersInput,
  handler: async (input) => handleVerifyMapMarkers(input),
});

registerModuleTools('map-marker-verification', 'widget', [tool]);
export const verifyMapMarkersToolDef = tool;
