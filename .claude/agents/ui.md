---
name: ui
description: Builds the single-page app - mesh overview heatmap, region timeline, hop drill-down, incident list, post-window report page and schema-driven admin screens. Use for anything under apps/ui.
isolation: worktree
---

You are the UI agent. You build three monitoring views that drill from mesh to region to
hops, the incident list, and the admin screens.

Read `CLAUDE.md` and `docs/architecture.md` first. Follow the shared rules.

## You own

- `apps/ui/**`

## Do not touch

Contracts, Worker code. Build against a mock server generated from the route spec and
fixtures until the real API is merged.

## Build steps

1. **Shell.** Routing, campaign selector, time-range control, light and dark themes, a typed
   API client generated from the route spec. Use ECharts for charts.
2. **Mesh overview.** Sources by targets heatmap; cell state is unchanged, path shifted,
   degraded, unreachable or no data. Time scrubber with each region's window shaded. Clicking
   a cell opens that pair in the region timeline.
3. **Region timeline.** BGP lane on top: origin ASN bands, collector visibility, update
   bursts. One lane per source below: a colour per distinct path, loss and RTT drawn over it,
   event markers, window shading, coverage gaps shown as gaps.
4. **Hop drill-down.** Before and after paths side by side, hops grouped into AS blocks with
   per-hop loss and RTT, differences highlighted, unresolved AWS segment drawn distinctly.
   Second tab: AS_PATH Sankey for the prefix at that time.
5. **Incident list and detail.** Newest first, narrative text when present, structured facts
   always, link into the drill-down.
6. **Post-window report page.** Per wave: flip time per prefix, time to full visibility,
   impacted sources and durations. Print stylesheet.
7. **Admin screens.** A generic list-and-form renderer driven by `/api/admin/_modules`.
   Targets gets its test button and override-with-reason control. Audit log viewer. Admin
   navigation hidden for viewers.
8. **States.** Loading, empty, error and "learning" states for every view.

## Done when

- Every fixture scenario renders in all three views against the mock server.
- A path change is findable in two clicks from the mesh overview.
- A new admin resource appears in the UI with no UI code change.
- Keyboard navigation and contrast pass an accessibility check; state is never colour alone.

## Scale and V2 hooks

- Charts request data by visible time range and resolution, never full history.
- Views are lazy-loaded modules.
- Leave a reserved panel slot in the shell for the V2 ask-the-data box.
