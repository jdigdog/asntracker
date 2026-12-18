# Fixtures

Every fixture here is **synthetic** (`"synthetic": true`): hand-built to the provider's
documented response shape, linked in `documentedShape`. None were recorded, because tests never
call the providers and the build sandbox cannot reach them. When a real response is recorded
later, add it as a new file with `"synthetic": false`; do not overwrite these.

Tests in `test/fixtures.test.ts` check every file against the envelope below and check
`expected` against the contract schemas.

## Provider fixture envelope

```json
{
  "synthetic": true,
  "description": "what the case represents",
  "documentedShape": "https://… (provider docs)",
  "context": { "inputs the mapping needs besides the response" },
  "response": { "the provider payload, verbatim" },
  "expected": { "what the adapter returns, in contract shapes" }
}
```

## Probe provider (`probe/globalping/`)

| File | Case | `expected` |
| --- | --- | --- |
| `mtr-tcp-clean.json` | TCP MTR, every hop answers | `{status, results: ProbeResult[]}` |
| `mtr-tcp-lossy.json` | target answers 2 of 3 probes | loss 33.3 |
| `mtr-tcp-unreachable.json` | silent after the upstream edge | `reached: false`, loss 100 |
| `mtr-tcp-blank-aws-hops.json` | two silent cloud hops, target answers | reached, loss 0, silent hops `answered: false`, `lossPct: null` |
| `mtr-probe-offline.json` | probe offline | `status: probe_offline`, no loss |
| `mtr-unresolved-target.json` | DNS failure on the probe | `status: unresolved_target`, no loss |
| `measurement-in-progress.json` | fetched too early | `{status: "pending"}` |
| `create-measurement.json` | POST response | `{providerRef}` |
| `rate-limited.json` | HTTP 429 | `RateLimitedError`, `retryAfterSeconds` |
| `limits.json` | limits endpoint | `ProbeLimits` |
| `probes-list.json` | probe list incl. excluded networks and cloud tags | `{eligible: ProbeInfo[]}` |

Hop mapping: `ttl` is the 1-based position; `answered` is `resolvedAddress !== null`; `asn` is the
first entry of the provider's ASN list; `hostname` is null when it only repeats the address;
silent hops have `lossPct`/RTTs null (never 100). Sample `reached` is true when the last hop is the
resolved target address; `lossPct`/RTTs come from that hop; when not reached, `lossPct` is 100.

## BGP providers (`bgp/radar/`, `bgp/ris-live/`)

| File | Case | `expected` |
| --- | --- | --- |
| `radar/routes-amazon-origin.json` | old origin only | `{state: BgpStateInput}` |
| `radar/routes-campaign-origin.json` | region ASN is origin | `campaignAsnPresent: true` |
| `radar/routes-both-origins.json` | 6/10 new, 4/10 old (MOAS) | two origins |
| `radar/prefixes-within-range.json` | announced more-specifics | `{prefixes}` sorted |
| `ris-live/announce.json` | one UPDATE, two prefixes | `{updates: BgpUpdateInput[]}` |
| `ris-live/withdraw.json` | one withdrawal | empty AS_PATH |
| `ris-live/window-stream.json` | duplicate, error, disconnect | `{updates, gaps}` |

## Window scenario semantics (`scenarios/window-basic/`)

`scenario.json` holds a seed (load it with `loadSeed`), the origin lookup table for hop
enrichment, watched prefixes, every distinct path (keyed, with hashes), samples (each naming its
`pathKey`), BGP states and BGP updates. `expected-events.json` and `expected-incidents.json` are
written from these rules, which the detector implements:

1. **Baselines** use pre-window samples only and keep `as_hash` values with share at least
   `detect.baseline.min_share`. Target-hop origins come from the origin lookup at measurement time.
2. **Rules fire on onset, not on every sample.**
   - `AS_PATH_SHIFT`: the sample reached the target, and its `as_hash` is outside the baseline set
     and was not seen before for that pair in the current epoch. ECMP alternation between baseline
     paths never fires.
   - `LOSS`: loss above baseline p95 + `detect.loss.p95_plus_points`, when the previous sample for
     the pair was not above it. Not raised when the target was not reached (that is `UNREACHABLE`).
     Silent hops never count as loss.
   - `LATENCY`: RTT above baseline p95 × (1 + `detect.latency.p95_plus_ratio`), onset only.
   - `UNREACHABLE`: `reached` false when the previous sample reached the target.
   - `ORIGIN_CHANGE`: a BGP state gains an origin ASN its previous state lacked, or a campaign ASN
     appears for the first time.
   - `MOAS`: two or more origins, when the previous state had one.
   - Severities come from `EVENT_SEVERITY`. Event time is the sample's `measuredAt` or the
     state's `polledAt`.
3. **Incidents**: events in one region, each within `detect.incident.group_minutes` of the
   previous one, form one incident. `openedAt` is the first event; the anchor is the first BGP
   event (`ORIGIN_CHANGE` before `MOAS` at the same instant), else the first event. `closedAt` is
   the last event plus `detect.incident.close_quiet_minutes`; `durationMinutes` is
   `closedAt - openedAt`.
4. **Summary fields**: `prefixes` are the region's watched prefixes; `originsBefore` comes from
   the last state before `openedAt`, `originsAfter` from the last state at or before `closedAt`;
   `campaignAsnFirstSeenAt` is the first state for the region with the region ASN present;
   `visibility.peerShare*` is the peer share of the region ASN as origin (0 when absent) at
   those two states; per-source `durationMinutes` runs from the first degraded sample (loss,
   latency or unreachable) to the next healthy sample (0 when only paths changed);
   `peakLossPct` is the highest sample loss among the incident's events (0 when there is none);
   `impactObserved` is true when any `LOSS`, `LATENCY` or `UNREACHABLE` event is present.
   `sourcesAffected` is ordered by source id, `eventTypes` alphabetically.

Regenerate with `npm run fixtures:scenario`; a test fails when the committed files are stale.
