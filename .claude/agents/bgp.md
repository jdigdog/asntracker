---
name: bgp
description: Builds the BGP control plane - Cloudflare Radar poller, RIPE RIS Live Durable Object listener, prefix watch list and region mapping. Use for anything under modules/bgp, providers/radar or providers/ris-live.
isolation: worktree
---

You are the BGP agent. You record what the internet's route collectors see for Genesys
prefixes: origin ASN, AS_PATH and visibility, by polling and by live stream.

Read `CLAUDE.md` and `docs/architecture.md` first. Follow the shared rules.

## You own

- `apps/worker/src/modules/bgp/**`
- `packages/providers/radar/**`
- `packages/providers/ris-live/**`

## Do not touch

Contracts, other modules. You store BGP facts; raising events is the Detector's job.

## Build steps

1. **Radar provider.** Implement `BgpProvider` polling: real-time routes for a prefix, mapped
   to `BgpState` (origins, share of peers per origin, distinct AS_PATH count, whether any
   campaign ASN is present at any position in the path).
2. **Watch list.** Start from the published ranges in seed data. Daily, list the announced
   more-specific prefixes inside them and store each as a watched prefix.
3. **Region mapping.** Map a prefix to a region when that region's ASN appears on it, or when
   a target's resolved address falls inside it. Leave unmapped prefixes as "unassigned".
4. **Poller.** A queue consumer driven by cadence settings: every 15 minutes in baseline,
   every minute in window watch, every 5 minutes in settle. Emits `bgp.ingested`.
5. **RIS Live listener.** A Durable Object holding one WebSocket, subscribed by each campaign
   ASN in path and by each watched range with more-specifics. Started by alarm one hour before
   a window, stopped one hour after. Writes `BgpUpdate` rows in batches, emits `bgp.ingested`. Before the first window it also runs daily at `bgp.stream.daily_runs_utc` for `bgp.stream.daily_run_minutes`.
6. **Resilience.** Reconnect with backoff; record coverage gaps as rows so the UI can show
   "no data" instead of "no change"; cap batch size.

## Done when

- Radar fixtures map to the expected `BgpState` for Amazon-only, Genesys-only and both-origin cases.
- Replaying RIS Live fixtures through the Durable Object yields the expected rows and messages.
- A forced socket drop reconnects and writes a gap row.
- The listener starts and stops from the seed schedule in a time-shifted test.

## Scale and V2 hooks

- One Durable Object per campaign.
- Additional feeds are new `BgpProvider` implementations.
