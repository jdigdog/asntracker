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
- Network names and roles come from `/api/asns` through the shell's session cache
  (`src/lib/asnDirectory.ts`): each view asks once for every ASN it shows, requests in the same
  tick are merged, at most 100 ASNs go in one call, and ASNs already known are not asked again.
  Labels read "AS<n> name" where a name exists. Network colours follow the campaign role (region
  ASN green, excluded and probe networks their own colour, transit networks distinct per view in order of first appearance; `src/lib/asnColours.ts`).
- The mesh splits the API's `path_shifted` by `onRegionAsn`: "On new ASN" when the path crosses
  the region ASN, "Shifted elsewhere" when its networks are known and do not include it, and
  "Shifted, networks pending" when the path's networks are not known yet (`onRegionAsn` null).

## Bundle budget

The shell (`index-*.js`) stays under 50 kB minified; each view is its own lazy chunk under
25 kB. ECharts is one lazy chunk, `echarts-*.js`, loaded the first time a chart renders. It
holds only the chart types and components registered in `src/charts/echarts.ts` and is
budgeted at **700 kB minified, 230 kB gzip** (about 640 kB and 215 kB today, ECharts 6.1).
Vite warns about it because it is over its default 500 kB limit. The warning is left on, not
raised, so that any other chunk that grows past 500 kB is still reported. To add an ECharts
component, register it in `src/charts/echarts.ts` and check that the chunk stays within budget.
No source maps are written, because `dist/` is served publicly as it is.
