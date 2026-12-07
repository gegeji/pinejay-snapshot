# NanoClaw Runtime Board (web/)

Browser dashboard for monitoring the NanoClaw v2 host. Built with React 19,
React Router 6, Tailwind v4, and hand-written shadcn-style primitives.

## Architecture

- **Single fetch entry**: `web/src/hooks/useSnapshotV2.ts` polls
  `GET /api/runtime-board/snapshot` (the v2 graph wire — v1 retired in E-027)
  every 5s with SWR-like keep-last semantics, plus a `snapshot-dirty` realtime
  refetch. Mounted once in `AppLayout` and shared through the React Router
  outlet context.
- **Layout**: `AppLayout` renders the top `StatusStrip` (4 diagnostic chips +
  live clock) and the left `Sidebar` (5 nav items with red/amber badges).
- **Pages**: each page is self-contained — adding one is a new file under
  `src/pages/` and a new route in `App.tsx`. Retired or merged routes stay
  in `App.tsx` as redirects.
- **Primitives** under `src/components/ui/`: `Card`, `Badge`, `Pill`,
  `Button`, `Drawer`, `Segment`, `Skeleton`, `FilterChip`, `KvList`. No
  external component library.

## Development

```bash
# Run host (serves the snapshot API on :3010 by default)
pnpm run dev

# In a second terminal, run Vite with HMR
pnpm exec vite --config web/vite.config.ts
```

Vite proxies `/api` to `http://127.0.0.1:3010` (override the port by setting
`NANOCLAW_RUNTIME_BOARD_PORT` in the host's environment and editing
`web/vite.config.ts`'s proxy target to match).

## Build

```bash
pnpm run build:web   # outputs web/dist/, served by the host at /runtime/
```

## Tests

```bash
pnpm run test:web         # vitest jsdom run
pnpm run test:web:watch   # vitest watch mode
```

Tests live next to the source: `Foo.tsx` + `Foo.test.tsx`. Page-level smoke
tests render the full `AppLayout + Route` tree with a stubbed fetch.

## Adding a tab

1. Create `src/pages/MyPage.tsx`.
2. Add a route to `src/App.tsx`.
3. Add a `NavLink` entry to `src/components/Sidebar.tsx` (and a count/sev
   for the badge if the page deserves one).
4. Optionally add a status-strip chip in `src/components/StatusStrip.tsx`
   if the page surfaces a global error signal.

## Tokens

Design tokens live in `src/index.css` as CSS variables and are exposed as
Tailwind utilities via `@theme inline`. The palette is Linear/Vercel
minimalist dark — a single mint accent, severity colors emerald/amber/rose,
no grain, no glow.
