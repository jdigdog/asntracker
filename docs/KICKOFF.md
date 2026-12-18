# Kickoff prompts

Paste these one at a time into the Claude Code project (web, desktop or the Code tab on
iOS). Wait for each phase's pull requests to be reviewed and merged before sending the next.

## Before you start (one-time, done by you)

1. Push this repo to GitHub and connect it to Claude Code.
2. In GitHub repo settings, add Actions secrets `CLOUDFLARE_API_TOKEN` and
   `CLOUDFLARE_ACCOUNT_ID`. Deploys run from Actions on merge to `main`.
3. In Cloudflare, add Worker secrets when the Lead's `wrangler.toml` exists:
   `GLOBALPING_TOKEN`, `RADAR_API_TOKEN`.
4. Protect `main`: require pull requests and passing CI.

## Phase 0: contracts

> Use the lead agent. Build Phase 0 exactly as its definition describes: workspace skeleton,
> packages/contracts (types, interfaces, queue messages, D1 migrations, route spec, fixtures),
> the seed loader for seed/campaign-1.json, and wrangler.toml with staging and production
> environments. Open one pull request. Then run the reviewer agent on it and post its review.
> Stop and tell me when it is ready for me to merge.

## Phase 1: baseline collector

> Use the collector agent on its own branch. Build everything in its definition against the
> merged contracts. Open a pull request, run the reviewer agent on it, fix any must-fix items,
> and tell me when it is ready to merge. Do not start any other agent yet.

After merging, confirm in Cloudflare that hourly samples are being written for all targets.

## Phase 2: parallel fan-out

> Start four parallel threads, each on its own branch, each using its own agent and following
> its definition: bgp, detector, api-admin, ui. They depend only on packages/contracts and must
> not edit each other's paths. When a thread finishes, open its pull request and run the
> reviewer agent on it; fix must-fix items and re-review. Tell me as each one is ready to
> merge, and list any contract requests separately for the lead to decide.

## Phase 3: integrate, rehearse, narrate

> Use the lead agent. With all Phase 2 branches merged, wire the modules in
> apps/worker/src/index.ts, run the end-to-end fixture replay, and fix integration issues via
> small pull requests reviewed by the reviewer agent. Write docs/REHEARSAL.md with the exact
> steps for a window-mode rehearsal on staging.

> Use the ai agent on its own branch. Build the V1 steps only (narration, grounding check,
> report draft, fallback). Open a pull request and run the reviewer agent on it.

## V2 (after 31 January 2027)

> Use the ai agent. Build the V2 steps: ask-the-data and the MCP server.

> Use the api-admin and ui agents. Add the next admin modules as resource definitions:
> regions and windows, sources, watched prefixes, cadence and thresholds.

## Useful steering messages from your phone

- "Status of every thread, one line each, and what is waiting on me."
- "Pause the ui thread; the route spec is changing."
- "Run the reviewer agent on branch <name> again."
- "Summarise open contract requests for the lead."
