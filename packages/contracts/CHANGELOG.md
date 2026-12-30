# Contracts changelog

Every change to `packages/contracts` is recorded here. Breaking changes bump the major
version, and queue message schema changes bump `MESSAGE_VERSION`.

## 1.10.0 (daily stream runs before the first window)

Additive.

- Settings keys `bgp.stream.daily_runs_utc` (`["04:00", "16:00"]`; `[]` turns them off) and
  `bgp.stream.daily_run_minutes` (60): the stream listener also connects at these UTC times of
  day for this long, but only until the campaign's first window listen start (first window
  start minus `cadence.window.margin_minutes`). After that it listens around windows only.

## 1.9.0 (announcements of the new ASNs)

Additive.

- `AsnSighting` (`domain/bgp.ts`), `AsnSightingRepository` (`repositories.asnSightings`) and
  migration 0005 (`asn_sightings`, backfilled from `bgp_state`): one row per (region ASN,
  prefix) the route poller has seen it on, with first and last sighting, origin role and share,
  and `goneAt` once a stored poll no longer shows it. The bgp module writes it on every stored
  poll (`recordPoll`), so reads never scan `bgp_state`.
- Route `GET /api/asn-announcements?campaignId=` (`getAsnAnnouncements`,
  `AsnAnnouncementsResponse`): per enabled region, status `announcing` / `withdrawn` /
  `not_seen`, the prefixes and times (`watched` false once a prefix leaves the active watch
  list; such a sighting no longer counts as announced), and `announcingCount` /
  `latestFirstSeenAt` (newest `liveSince`) for the UI's tab flag.
- `BgpPollProvider.prefixesOriginatedBy?(asn)` (optional): prefixes the ASN originates
  anywhere. The bgp module watches those outside the published ranges as `discovered` rows
  whose parent range is the prefix itself.
- Settings keys `bgp.origin_scan.asns_per_tick` (2; 0 turns the scan off): region ASNs looked
  up per baseline poll tick, rotating through all of them; and
  `bgp.origin_scan.max_prefixes_per_asn` (16): scan rows kept per ASN. Scan rows poll at
  baseline cadence.

## 1.8.0 (public read on production)

Additive.

- `LookupQuotaRepository` (`repositories.lookupQuotas`) and migration 0004 (`lookup_quota`):
  fixed-window counters in D1, shared by every isolate. `take(key, windowStart, want, cap,
  pruneBefore)` grants up to `want` units atomically and never past `cap` in the window.
- Settings key `api.asn_names.lookups_per_5min` (60): network name lookups /api/asns may make
  per clock-aligned 5 minutes across all isolates, so public traffic cannot spend the Radar
  quota that BGP polling and enrichment depend on. (Open follow-up from Phase 3.)

## 1.7.0 (probe credits)

Additive.

- `ProbeLimits.creditsRemaining` (optional, `number | null`): prepaid tests the provider spends
  once the hourly limit is used up. The collector's budget guard adds them to the provider's
  hourly allowance, so window cadence is not held to the free hourly limit when credits exist.
  `budget.globalping.hourly_cap` still bounds spend per hour.

## 1.6.0 (Phase 3: report drafts, narrator tuning)

Additive except `NarrationRequest.promptVersion`, now `NarrationPromptVersion`.

- `ReportDraft` (`domain/report.ts`) and `reportDraftKey(regionId, windowEnd)`: the ai module
  writes the draft to the raw store at that key; the api module serves it at
  `GET /api/regions/{regionId}/report/draft`; the admin module approves it at
  `POST /api/admin/report-drafts/{regionId}/approve` (caller from the Access check, audited).
  Draft text is plain text; renderers escape it. `markdown` has no approval status line.
  (ai requests 2 and 3; a D1 table can replace the raw store later.)
- `NARRATION_PROMPT_VERSIONS` / `NarrationPromptVersion` (ai request 5).
- Settings keys `ai.narrator.timeout_seconds` (30), `ai.narrator.max_tokens` (256),
  `ai.narrator.temperature` (0.2), `ai.narrator.attempts` (2), `ai.narrator.max_chars` (700),
  `ai.report.wait_hours` (24) and `ai.report.check_days` (14).
- Deferred: `narrateReport` (reports stay template-built in V1), a `report_drafts` table, a
  `narrativeStatus` filter and narrative trace key, a shared `reportFacts` helper.

## 1.5.0 (Phase 3: ASN directory, mesh region-ASN flag)

Additive for consumers; the api module must fill the new mesh field.

- `AsnRole` and `AsnInfo` (`domain/asn.ts`), and `GET /api/asns?campaignId=&asns=` returning
  names and campaign roles for up to 100 ASNs, so the UI can name ASNs that appear only in BGP
  data. (ui request 1, PR 11.)
- `MeshCell.onRegionAsn` (`boolean | null`): whether the latest sample's AS path contains the
  cell's region ASN. (ui request 2, PR 11.)

## 1.4.0 (Phase 3: enrichment lookups)

Source-breaking for code that builds a `Providers` object (only `createProviders` and test
doubles): it must add the two new members. Additive for modules.

- `Providers.origins` (`OriginLookup | null`) and `Providers.asnNames` (`AsnNameLookup | null`),
  so the detector can enrich hops in production. (detector request 2, PR 9.)
- `OriginLookup.originAt` and `AsnNameLookup.name` take options: `maxAgeMs` for cached answers
  and a `LookupBudget` (a window budget in practice). A lookup that cannot answer throws `LookupFailedError`
  (with `retryAt` when known); `null` now means only "no covering route" / "no name".
- Settings keys `enrich.own_state_max_age_minutes` (360), `enrich.campaign_range_max_age_minutes`
  (5), `enrich.lookup.origins_per_5min` (200) and `enrich.lookup.names_per_5min` (100).
  The lookup budgets are per 5 minutes in an isolate, not per invocation, and the
  sample.ingested consumer now runs with `max_concurrency = 1`. This is a best-effort bound on
  calls that share the API quota with BGP polling (at most 150 polls per 5 minutes): a new
  isolate starts a fresh window, and 429 handling is the hard guard.
- Settings key `detect.baseline.min_enriched_samples` (48): below it a pair's baseline path set
  stays on probe paths.
- `Baseline.pathBasis` (`'probe' | 'enriched'`) and migration 0003 (`baselines.path_basis`,
  default `'probe'`), so the detector can tell baselines built before enrichment was on.
- `SPECIAL_USE_RANGES` and `isGlobalAddress` in `net.ts`; the guardrail allows exactly these
  literals.
- `net.ts`: `parsePrefixText`, `cidrWithin`, `isIpAddress`, `cidrLength`, shared prefix
  arithmetic for modules.
- Synthetic Radar fixtures for the longest-prefix-match lookup and the ASN entity lookup.

## 1.3.0 (Phase 3: settings keys, audit filter)

Additive. Every new settings key has a schema default, so a D1 that predates them still
parses. The storage settings reader uses a key's default when its row is missing, and also
when the stored value is invalid (with a warning), so a bad hand-written row in one of these
keys cannot stop every module. Required keys still throw.

- Settings keys `access.admin_emails` (default `[]`), `access.public_read` (`false`) and
  `admin.resolver.doh_url` (https URL or `null`). (api-admin requests 1, 2 and 12, PR 7.)
- Settings keys `detect.loss.baseline_since` (ISO timestamp or `null`) and
  `detect.baseline.lookback_days` (default 14). (detector requests 3 and 4, PR 9.)
- `AuditFilter.action`, applied in SQL before paging. (PR 7 request 6, PR 10 request 6.)
- Root `vitest.config.ts` runs `apps/ui`, so `npm test` includes the UI suite. (PR 10 request 2.)

## 1.2.0 (Phase 3: stream listener wiring)

Additive; no module changes needed.

- `DurableClient` interface and `ModuleContext.durables`, a client per Durable Object slot.
  The worker fills `durables.streamListener` from the `BGP_STREAM` binding, so the bgp
  module's cron can arm the per-campaign stream listener. (bgp contract request 1, PR 8.)

## 1.1.0 (Phase 0 review)

Additive; no module changes needed.

- Migration 0002 adds `seed_runs`, a per-campaign marker written when the seed is first
  applied. While it exists, regions, sources and targets are never seeded again, so rows an
  admin deleted stay deleted. Settings are still filled (insert missing keys only) on every
  run: they cannot be deleted through the API, and new default keys must reach existing
  deployments.
- `SeedRunRepository` and `Repositories.seedRuns`.

## 1.0.0 (Phase 0)

Initial contracts.

- Domain types (zod schemas with inferred TypeScript types): Campaign, Region, Target, Source,
  Hop, Path, Sample, Measurement, BgpState, BgpUpdate, WatchedPrefix, CoverageGap, Baseline,
  Event, Incident, IncidentSummary, AuditEntry, Setting, and the typed settings key map.
- Interfaces: ProbeProvider, BgpPollProvider, BgpStreamProvider, Narrator, Detector
  (discriminated sample/bgp input), OriginLookup, AsnNameLookup, RawStore, MessageBus,
  SqlDatabase, WorkerModule and ModuleContext, one repository interface per table, and a
  generic ResourceStore for admin resources.
- Queue messages, version 1: collect.requested, sample.ingested, bgp.ingested,
  incident.opened, incident.closed.
- D1 migration 0001: campaigns, regions, targets, sources, paths, measurements, samples,
  bgp_state, bgp_updates, watched_prefixes, coverage_gaps, baselines, events, incidents,
  settings, audit_log.
- Route table and generated OpenAPI 3.1 spec (openapi/openapi.json) for read routes and
  /api/admin/*.
- Canonical path hashing (hash.ts) and region mode calculation (schedule.ts).
- Settings defaults for keys the seed file lacks (settings-defaults.json).
- Synthetic provider fixtures and the window-basic scenario with expected events and incidents.
