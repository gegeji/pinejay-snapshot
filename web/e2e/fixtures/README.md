# E2E fixtures

Seed JSON files consumed by `helpers/seed.ts:loadFixture(request, name)` and by
the agent-readable tests in `src/core/runtime-board/` (`agent-readable*.test.ts`).
Each file is an envelope `{ name, description, events: RuntimeEventInput[] }`;
helper only consumes `events`. Other top-level fields are documentation
that ground-truth computers may read directly (e.g. `syntheticStaleSessions`
in `critical-overload.json`).

When adding fixtures: keep occurredAt deterministic (no `Date.now()`),
keep severity in `info|warn|error|critical`, keep kind in the sub-1
`ALL_KINDS` array (the inject route validates this server-side and will
400 on typos).
