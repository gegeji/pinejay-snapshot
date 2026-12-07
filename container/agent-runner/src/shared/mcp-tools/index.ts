import './core.js';
import './cli.js';
import './voice.js';
import './scheduling.js';
import './interactive.js';
import './learning.js';
import './agents.js';
import './self-mod.js';
import './prefetch.js';
import './feed.js';
import './email.js';
import './agently-mail.js';
import './feedback.js';
import './chronicle.js';
import './hermes-curation.js';
import './hermes-feedback.js';
import './hermes-review.js';
import './video-transcription.js';
import './browser-gateway.js';
import './widget.js';
import './widget-direction.js';
import './widget-state.js';
import './widget-visual-review.js';
import './map-marker-verification.js';
import './map-route-verification.js';
import './charts.js';
import './image-generation.js';
import './execute-code.js';
import './skills-hub.js';
import './weather-alerts.js';
import './panel.js';
import './nmem-read-tools.js';
import './wiki.js';
import './wordbank.js';
import { startMcpServer } from './server.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

startMcpServer().catch((err) => {
  log(`MCP server error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
