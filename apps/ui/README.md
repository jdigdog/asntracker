# UI

Single-page app served by the Worker's static assets binding from `apps/ui/dist`.
Preact for views, ECharts for charts (loaded on demand), Vite for the build.

| Command (from the repo root) | What it does |
| --- | --- |
| `npm run dev:mock -w @routemon/ui` | Dev server answering `/api` from the mock server (`MOCK_ROLE=viewer` for the viewer role) |
| `npm run dev -w @routemon/ui` | Dev server proxying `/api` to `API_TARGET` (default `http://127.0.0.1:8787`, `wrangler dev`) |
| `npm run gen:api -w @routemon/ui` | Regenerates `src/api/generated.ts` from the contracts route table |
| `npm test -w @routemon/ui` | UI tests (happy-dom, mock server, no network) |
| `npm run build -w @routemon/ui` | UI tests, then the production build into `dist/` |

## Layout

```
scripts/gen-api*.ts   typed client generator (route table -> src/api/generated.ts)
mock/                 mock API generated from the route table and fixture scenarios
src/app/              shell: routing, campaign and time range, theme, ask-the-data slot
src/views/            mesh, timeline, drill, incidents, report, admin (each a lazy chunk)
src/theme/tokens.ts   colours for both themes; tests check WCAG contrast
test/                 view, state, accessibility, admin and scale tests
```

## Rules the code keeps

- Browser code imports only types from `@routemon/contracts`; nothing from the contracts
  runtime ends up in the bundle.
- Charts ask for the visible range at a resolution chosen from its length (`raw` up to 24 h,
  `5m` up to 7 days, `1h` beyond); zooming requests the narrower range.
- Admin screens are rendered from `/api/admin/_modules`; a new resource needs no UI change.
- Every state has text or a glyph next to its colour.
