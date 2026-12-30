# Architecture reference

Condensed from the architecture draft. Where this file and an agent definition disagree, the
agent definition wins for that agent's scope and the Lead resolves the difference.

## What is being observed

Genesys is adding its own regional ASNs to the AS_PATH of its prefixes, region by region, on
four Sundays in January 2027 (see `seed/campaign-1.json`).

| Plane | What changes | Source |
| --- | --- | --- |
| Control plane (BGP) | Origin ASN and AS_PATH per prefix; withdrawals and re-announcements | Cloudflare Radar BGP API (poll), RIPE RIS Live (stream) |
| Data plane | Reachability, loss, latency, IP-hop shifts during reconvergence | Globalping TCP MTR and ping from non-AWS probes |

A clean migration may show no hop change. The BGP lane proves when the change happened; the
probe lanes show whether anyone felt it. The Genesys ASN is matched at any position in the
path, not only at the origin.

## Components (one Worker deployment)

| Component | Cloudflare product | Job |
| --- | --- | --- |
| Scheduler | Cron Trigger, every minute | Decides mode per region (baseline, window watch, settle) and enqueues jobs |
| Probe collector | Worker + Queue | Tick N creates measurements; a later tick fetches results |
| BGP poller | Worker + Queue | Radar routes per watched prefix |
| RIS Live listener | Durable Object | One WebSocket, armed around each window, plus daily runs (`bgp.stream.daily_runs_utc`) before the first window |
| Detector | Worker + Queue | Enrichment, hashing, baselines, events, incidents |
| Index store | D1 | Queryable tables |
| Raw store | R2 | Every raw provider response |
| Narration | Workers AI | One call per incident and per report |
| UI and API | Static assets + JSON routes | Views and admin portal |
| Access control | Cloudflare Access | Viewer and admin roles |

## Modularity principles

- Providers behind interfaces: `ProbeProvider`, `BgpProvider`, `Narrator`.
- Stages joined by queues: cron only enqueues; collect, detect and narrate are separate consumers.
- Detectors are plug-ins implementing one `Detector` interface, registered in a list.
- Configuration is data: regions, targets, sources, cadence, thresholds are rows.
- Campaigns: a `campaigns` table groups regions, windows and targets. The ASN migration is campaign one.
- Storage behind a repository layer: modules never write SQL directly.
- Bounded growth: paths stored once, samples as small rows, hourly rollups after 30 days, raw JSON in R2.

## Data model (D1)

| Table | One row per | Key columns |
| --- | --- | --- |
| `campaigns` | Monitoring campaign | Name, published ranges, excluded source ASNs, default probe |
| `regions` | Region in a campaign | AWS code, ASN, window start and end (UTC) |
| `targets` | Probe target | Hostname or IP, region, protocol, port, enabled, state (learning, active, retired), label, notes |
| `sources` | Source slot | Metro, country, ASN, network name, type, fallback-for |
| `paths` | Distinct path | `ip_hash`, `as_hash`, hops JSON (IP, ASN, ASN name, rDNS) |
| `samples` | Source x target x round | Timestamp, path ref, resolved address, reached, loss %, avg and worst RTT |
| `bgp_state` | Prefix x poll | Origins, share of peers per origin, distinct AS_PATH count, campaign ASN present |
| `bgp_updates` | RIS Live message | Timestamp, collector, peer ASN, prefix, AS_PATH, announce or withdraw |
| `events` | Detected change | Type, region, source, time, before and after refs, severity |
| `incidents` | Group of events | Region, opened, closed, structured summary, narrative, narrative input |
| `settings` | Key | Value |
| `audit_log` | Admin write | User, time, resource, before, after |

## Detection rules

1. Baseline: per source-target pair, the set of `as_hash` values seen in at least 5% of
   pre-window samples, plus loss and RTT percentiles.
2. `AS_PATH_SHIFT`: sample `as_hash` outside the baseline set. `IP_PATH_SHIFT` is low severity.
3. `ORIGIN_CHANGE`: new origin ASN, or campaign ASN appearing anywhere in an AS_PATH. `MOAS`
   when two origins coexist.
4. `LOSS`: above baseline p95 + 2 points. `LATENCY`: above baseline p95 + 20%. `UNREACHABLE`.
5. Incidents: events for one region within five minutes, anchored on the BGP event.

## Cadence

| Mode | When | Probes | BGP |
| --- | --- | --- | --- |
| Baseline | Outside windows | Full mesh MTR hourly | Radar every 15 min |
| Window watch | Window plus or minus 1 hour | MTR every 2 min to that region from all sources | RIS Live + Radar every minute |
| Settle | 24 hours after a window | Full mesh MTR every 30 min | Radar every 5 min |

Globalping free allowance for a registered user is 500 tests per hour; one probe running one
test is one test. 22 sources x 20 targets is 440 tests per round.

## Targets

Netdiag hosts answer on tcp/3478 and udp/3478 (STUN), tcp/5061 and tcp/8061 (SIP), and
udp/16384-65535 (media). ICMP is unconfirmed. Default probe is TCP MTR to port 3478.
MTR hops inside AWS often do not answer; treat them as an unresolved segment, not loss.

## UI views

1. Mesh overview: sources x targets heatmap with time scrubber and window shading.
2. Region timeline: BGP lane on top, one lane per source, a colour per distinct path.
3. Hop drill-down: before and after paths grouped by AS, differences highlighted; AS_PATH Sankey.

Plus incident list, post-window report page, and `/admin`.

## Admin portal

Each admin module is a D1 table, CRUD routes under `/api/admin/<resource>`, and a field schema
that drives a shared list-and-form screen. V1 modules: targets, audit log. Shared plumbing:
separate Access policy for admin, audit on every write, settings table, config export/import.

## AI scope

- V1: event narration, post-window report draft. Detection stays deterministic.
- V2: ask-the-data (read-only text-to-SQL), MCP server.
- Not scheduled: document retrieval, LLM anomaly detection.
