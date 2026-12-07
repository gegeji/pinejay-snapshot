#!/bin/bash
# NanoClaw agent container entrypoint.
#
# The host passes initial session parameters via stdin as a single JSON blob,
# then the agent-runner opens the session DBs at /workspace/{inbound,outbound}.db
# and enters its poll loop. All further IO flows through those DBs.
#
# exec makes bun tini's direct child so it receives signals.

set -e

cat > /tmp/input.json


exec bun run /app/src/index.ts < /tmp/input.json
