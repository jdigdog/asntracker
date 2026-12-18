# Genesys ASN migration route monitor

A Cloudflare Worker that records how the public internet sees Genesys Cloud prefixes
before, during and after the January 2027 ASN migration windows. It watches two planes:

- **Control plane (BGP):** origin ASN, AS_PATH and collector visibility per prefix, from
  Cloudflare Radar (polling) and RIPE RIS Live (streaming).
- **Data plane:** TCP MTR and ping from non-AWS Globalping probes to the Genesys netdiag hosts.

Read `docs/architecture.md` before starting any work. Seed data is in `seed/campaign-1.json`.
The phase prompts for running the build are in `docs/KICKOFF.md`.

## Repository layout

```
packages/contracts      types, D1 migrations, API route spec, fixtures   (Lead only)
packages/providers      globalping, radar, ris-live, workers-ai adapters
apps/worker/src/modules collector, bgp, detector, api, admin, ai
apps/ui                 single-page app
seed/                   campaign seed data
docs/                   architecture and kickoff prompts
.claude/agents/         one definition per build agent
```

## Rules every agent follows

1. **Contracts are read-only.** Only the Lead edits `packages/contracts`. If you need a change,
   write a contract request (reason + proposed diff) in your pull request description and keep
   working against the current version.
2. **Stay in your directory.** Your agent definition lists the paths you own. Everything else is
   off limits.
3. **Fixtures, not live APIs.** Tests never call Globalping, Radar, RIS Live or Workers AI.
   Only the Collector's production deployment talks to Globalping.
4. **Depend on interfaces.** Import provider and repository interfaces from contracts. Never
   import another module's internals.
5. **One branch per agent.** Small commits, one pull request per deliverable, CI green before
   review. Never push to `main`.
6. **No secrets in the repo.** Tokens live in Worker secrets and GitHub Actions secrets.
   Staging and production are separate Worker environments.
7. **Report in the same shape.** Each pull request states: what was built, how it was tested,
   what was not done, and any contract requests.

## Modularity checks (enforced in review)

- No module imports another module's files.
- No SQL outside repository implementations.
- No provider name (Globalping, Radar, RIS Live, Workers AI) outside `packages/providers`.
- No hard-coded region, ASN, hostname or prefix in code. Those come from seed data and D1.
- Thresholds, cadences and the active detector list are data in `settings`, not constants.

## Conventions

- TypeScript, strict mode. npm workspaces.
- Tests with Vitest. `npm run typecheck` and `npm test` must pass at the repo root.
- Queue message types carry a `version` field.
- All timestamps are UTC, ISO 8601.
- Deploys happen only from GitHub Actions on merge to `main`. Agents do not run `wrangler deploy`.

## Releases

- **V1 (before 10 January 2027):** collector, BGP, detector, API, admin targets module,
  UI, event narration, post-window report draft.
- **V2 (after 31 January 2027):** ask-the-data box, MCP server, further admin modules,
  RIPE Atlas provider.

## Build order

0. Lead: contracts. 1. Collector alone, deployed, so baseline accrues (target 24 December 2026).
2. BGP, Detector, API and admin, UI in parallel. 3. Integrate, rehearse window mode, then AI.
Every branch goes to the `reviewer` agent before a human merges it.
