# Contracts changelog

Every change to `packages/contracts` is recorded here. Breaking changes bump the major
version, and queue message schema changes bump `MESSAGE_VERSION`.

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
