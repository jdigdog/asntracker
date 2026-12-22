import {
  EVENT_SEVERITY,
  ResourceDefinition as ResourceDefinitionSchema,
  planSeed,
  type AuditEntry,
  type BgpState,
  type BgpUpdate,
  type Campaign,
  type CoverageGap,
  type Event,
  type EventRef,
  type EventType,
  type Hop,
  type Incident,
  type IncidentSummary,
  type Json,
  type Path,
  type Region,
  type ReportDraft,
  type ResourceDefinition,
  type Sample,
  type Setting,
  type Source,
  type Target,
} from '@routemon/contracts';
import adminModulesSnapshot from './fixtures/admin-modules.json';

/**
 * The admin modules the real API serves from GET /api/admin/_modules. A JSON snapshot of the
 * worker's TARGETS_DEFINITION (see the file's $comment for where it came from), parsed with the
 * contract schema so a drift in shape fails here. Contracts examples carry a smaller targets
 * definition; a contract request asks the Lead to publish the real one.
 */
export const REAL_ADMIN_MODULES: readonly ResourceDefinition[] = adminModulesSnapshot.modules.map((m) => ResourceDefinitionSchema.parse(m));

/**
 * In-memory data for the mock server, built from the contracts fixture scenarios
 * (fixtures/scenarios/<name>/). Each scenario becomes one campaign: its seed gives campaign,
 * regions, targets and sources; its paths, samples, BGP states and updates are stored as rows;
 * expected-events.json and expected-incidents.json become the events and incidents the detector
 * would have written. Nothing here is real data: the scenarios use documentation values only.
 */

export interface MockData {
  now: string;
  campaigns: Campaign[];
  regions: Region[];
  targets: Target[];
  sources: Source[];
  paths: Path[];
  samples: Sample[];
  bgpStates: BgpState[];
  bgpUpdates: BgpUpdate[];
  coverageGaps: CoverageGap[];
  events: Event[];
  incidents: Incident[];
  watchedPrefixes: { campaignId: string; prefix: string; regionId: string | null }[];
  settings: Setting[];
  audit: AuditEntry[];
  modules: ResourceDefinition[];
  /** Rows of generic admin resources other than targets, by resource name. */
  resources: Record<string, Record<string, Json>[]>;
  /**
   * Report drafts by region id. Empty at build: the mock server writes a draft on first read for
   * a region the scenario has reached (see server.ts); tests may put their own here.
   */
  reportDrafts: Record<string, ReportDraft>;
}

interface ScenarioFile {
  seed: unknown;
  watchedPrefixes: { prefix: string; regionId: string | null }[];
  paths: Record<string, { hops: Hop[]; ipHash: string; asHash: string | null }>;
  samples: (Omit<Sample, 'id' | 'pathId'> & { key: string; pathKey: string | null })[];
  bgpStates: Omit<BgpState, 'id'>[];
  bgpUpdates: Omit<BgpUpdate, 'id'>[];
}

interface ExpectedEvents {
  events: { type: EventType; regionId: string | null; sourceId: string | null; targetId: string | null; prefix: string | null; occurredAt: string; sampleKey: string | null }[];
}

interface ExpectedIncidents {
  incidents: { anchorType: EventType; summary: IncidentSummary }[];
}

const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

/** The three files of one fixture scenario, as loaded by ./fixtures.ts. */
export interface ScenarioFiles {
  name: string;
  scenario: unknown;
  expectedEvents: unknown;
  expectedIncidents: unknown;
}

function collapsedAsns(hops: readonly Hop[]): number[] {
  const out: number[] = [];
  for (const h of hops) if (h.answered && h.asn !== null && out[out.length - 1] !== h.asn) out.push(h.asn);
  return out;
}

export interface BuildOptions {
  /** Extra admin resource definitions (the UI must render them without code changes). */
  extraModules?: { definition: ResourceDefinition; rows: Record<string, Json>[] }[];
  /** Leave out the learning target added to the first region without a target. */
  noLearningTarget?: boolean;
}

/** Pure: builds the mock rows from loaded scenario files. */
export function buildMockData(files: ScenarioFiles[], options: BuildOptions = {}): MockData {
  const data: MockData = {
    now: '',
    campaigns: [],
    regions: [],
    targets: [],
    sources: [],
    paths: [],
    samples: [],
    bgpStates: [],
    bgpUpdates: [],
    coverageGaps: [],
    events: [],
    incidents: [],
    watchedPrefixes: [],
    settings: [],
    audit: [],
    modules: [...REAL_ADMIN_MODULES.map((m) => structuredClone(m)), ...(options.extraModules ?? []).map((m) => m.definition)],
    resources: Object.fromEntries((options.extraModules ?? []).map((m) => [m.definition.name, m.rows.map((r) => ({ ...r }))])),
    reportDrafts: {},
  };

  // Load every scenario first so the clock can be set after the last measurement.
  const loaded = files.map((f) => ({
    name: f.name,
    scenario: f.scenario as ScenarioFile,
    expectedEvents: f.expectedEvents as ExpectedEvents,
    expectedIncidents: f.expectedIncidents as ExpectedIncidents,
  }));
  let last = 0;
  for (const l of loaded) {
    for (const s of l.scenario.samples) last = Math.max(last, Date.parse(s.measuredAt));
    for (const s of l.scenario.bgpStates) last = Math.max(last, Date.parse(s.polledAt));
  }
  // "Now" is the first half hour after the last measurement.
  const half = 30 * MINUTE;
  data.now = iso(Math.ceil((last + MINUTE) / half) * half);

  let pathSeq = 1;
  let sampleSeq = 1;
  let stateSeq = 1;
  let updateSeq = 1;
  const settingsMerged: Record<string, Json> = {};

  for (const { scenario, expectedEvents, expectedIncidents } of loaded) {
    const created = iso(Date.parse(scenario.samples[0]?.measuredAt ?? data.now) - 60 * MINUTE);
    const plan = planSeed(scenario.seed, created);
    const campaign = plan.campaign;
    data.campaigns.push(campaign);
    data.regions.push(...plan.regions);
    data.sources.push(...plan.sources);
    Object.assign(settingsMerged, plan.settings);

    // Targets in the seed have been learning for the baseline period and are now active.
    const firstSampleByTarget = new Map<string, string>();
    for (const s of scenario.samples) if (!firstSampleByTarget.has(s.targetId)) firstSampleByTarget.set(s.targetId, s.measuredAt);
    for (const t of plan.targets) {
      const since = firstSampleByTarget.get(t.id);
      data.targets.push(since ? { ...t, state: 'active', stateChangedAt: iso(Date.parse(since) + 24 * 60 * MINUTE), updatedAt: iso(Date.parse(since) + 24 * 60 * MINUTE) } : t);
    }
    // One newly added target, still learning, so every cell state appears in the mesh.
    const bare = plan.regions.find((r) => !plan.targets.some((t) => t.regionId === r.id));
    if (bare && !options.noLearningTarget) {
      const host = `new-target.${bare.awsRegion}.example.net`;
      data.targets.push({
        ...plan.targets[0]!,
        id: `${campaign.id}:${host}:tcp:3478`,
        regionId: bare.id,
        host,
        state: 'learning',
        label: `${bare.name} target`,
        stateChangedAt: iso(Date.parse(data.now) - 120 * MINUTE),
        createdAt: iso(Date.parse(data.now) - 120 * MINUTE),
        updatedAt: iso(Date.parse(data.now) - 120 * MINUTE),
      });
    }

    for (const w of scenario.watchedPrefixes) data.watchedPrefixes.push({ campaignId: campaign.id, prefix: w.prefix, regionId: w.regionId });

    const pathIdByKey = new Map<string, number>();
    const firstSeen = new Map<string, string>();
    for (const s of scenario.samples) if (s.pathKey && !firstSeen.has(s.pathKey)) firstSeen.set(s.pathKey, s.measuredAt);
    for (const [key, p] of Object.entries(scenario.paths)) {
      const id = pathSeq++;
      pathIdByKey.set(key, id);
      data.paths.push({
        id,
        ipHash: p.ipHash,
        asHash: p.asHash,
        hops: p.hops,
        hopCount: p.hops.length,
        firstSeenAt: firstSeen.get(key) ?? created,
        enrichedAt: firstSeen.get(key) ?? created,
      });
    }

    const sampleByKey = new Map<string, Sample>();
    const pairSamples = new Map<string, Sample[]>();
    for (const raw of scenario.samples) {
      const { key, pathKey, ...rest } = raw;
      const sample: Sample = { ...rest, id: sampleSeq++, pathId: pathKey ? (pathIdByKey.get(pathKey) ?? null) : null };
      data.samples.push(sample);
      sampleByKey.set(key, sample);
      const pk = `${sample.sourceId}|${sample.targetId}`;
      pairSamples.set(pk, [...(pairSamples.get(pk) ?? []), sample]);
    }

    const states: BgpState[] = scenario.bgpStates.map((s) => ({ ...s, id: stateSeq++ }));
    data.bgpStates.push(...states);
    data.bgpUpdates.push(...scenario.bgpUpdates.map((u) => ({ ...u, id: updateSeq++ })));

    const pathOf = (id: number | null) => (id === null ? undefined : data.paths.find((p) => p.id === id));
    const previousSample = (s: Sample) => {
      const lane = pairSamples.get(`${s.sourceId}|${s.targetId}`) ?? [];
      const i = lane.indexOf(s);
      return i > 0 ? lane[i - 1]! : null;
    };
    const stateAt = (prefix: string | null, at: string) => states.find((s) => s.prefix === prefix && s.polledAt === at) ?? null;
    const stateBefore = (st: BgpState) => {
      const earlier = states.filter((s) => s.prefix === st.prefix && s.polledAt < st.polledAt);
      return earlier[earlier.length - 1] ?? null;
    };

    // Events, ids made deterministic from rule, subject and time (like the detector).
    const events: Event[] = expectedEvents.events.map((e, i) => {
      const sample = e.sampleKey ? (sampleByKey.get(e.sampleKey) ?? null) : null;
      let before: EventRef | null = null;
      let after: EventRef | null = null;
      let detail: Record<string, Json> = {};
      if (e.type === 'AS_PATH_SHIFT' || e.type === 'IP_PATH_SHIFT') {
        const prev = sample ? previousSample(sample) : null;
        if (prev?.pathId) before = { kind: 'path', id: prev.pathId };
        if (sample?.pathId) after = { kind: 'path', id: sample.pathId };
        detail = { asPathBefore: collapsedAsns(pathOf(prev?.pathId ?? null)?.hops ?? []), asPathAfter: collapsedAsns(pathOf(sample?.pathId ?? null)?.hops ?? []) };
      } else if (e.type === 'LOSS' || e.type === 'LATENCY') {
        before = { kind: 'baseline', id: `${e.sourceId}|${e.targetId}|0` };
        if (sample) after = { kind: 'sample', id: sample.id };
        detail = e.type === 'LOSS' ? { lossPct: sample?.lossPct ?? null } : { rttAvgMs: sample?.rttAvgMs ?? null };
      } else if (e.type === 'UNREACHABLE') {
        const prev = sample ? previousSample(sample) : null;
        if (prev) before = { kind: 'sample', id: prev.id };
        if (sample) after = { kind: 'sample', id: sample.id };
        detail = { lossPct: sample?.lossPct ?? null };
      } else {
        const st = stateAt(e.prefix, e.occurredAt);
        const prev = st ? stateBefore(st) : null;
        if (prev) before = { kind: 'bgp_state', id: prev.id };
        if (st) after = { kind: 'bgp_state', id: st.id };
        detail = { originsBefore: prev?.origins.map((o) => o.asn) ?? [], originsAfter: st?.origins.map((o) => o.asn) ?? [] };
      }
      return {
        id: `${campaign.id}:evt:${String(i + 1).padStart(4, '0')}:${e.type.toLowerCase()}`,
        campaignId: campaign.id,
        type: e.type,
        severity: EVENT_SEVERITY[e.type],
        regionId: e.regionId,
        sourceId: e.sourceId,
        targetId: e.targetId,
        prefix: e.prefix,
        occurredAt: e.occurredAt,
        detectedAt: iso(Date.parse(e.occurredAt) + 15_000),
        before,
        after,
        detail,
        incidentId: null,
        ruleVersion: 1,
      };
    });

    expectedIncidents.incidents.forEach((x, i) => {
      const id = `${campaign.id}:inc:${String(i + 1).padStart(4, '0')}`;
      const s = x.summary;
      const members = events.filter((e) => e.regionId === s.region.id && e.occurredAt >= s.openedAt && e.occurredAt <= s.closedAt);
      for (const e of members) e.incidentId = id;
      const anchor = members.find((e) => e.type === x.anchorType) ?? members[0] ?? null;
      const summary: IncidentSummary = { ...s, incidentId: id, anchorEventId: anchor?.id ?? null };
      const closed = s.closedAt <= data.now;
      // The first incident carries a narrative; later ones show the structured facts alone.
      const narrated = i === 0;
      data.incidents.push({
        id,
        campaignId: campaign.id,
        regionId: s.region.id,
        status: closed ? 'closed' : 'open',
        openedAt: s.openedAt,
        closedAt: closed ? s.closedAt : null,
        anchorEventId: anchor?.id ?? null,
        summary: closed ? summary : null,
        narrative: narrated ? narrativeFor(summary) : null,
        narrativeStatus: narrated ? 'generated' : 'none',
        narrativeInput: narrated ? summary : null,
        narrativeModel: narrated ? 'mock-narrator' : null,
        promptVersion: narrated ? 'mock-1' : null,
      });
    });
    data.events.push(...events);
  }

  data.settings = Object.entries(settingsMerged)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => ({ key, value, updatedAt: data.campaigns[0]?.createdAt ?? data.now, updatedBy: 'seed' }));
  data.audit.push({
    id: 1,
    at: data.campaigns[0]?.createdAt ?? data.now,
    user: 'seed',
    role: 'admin',
    action: 'import',
    resource: 'config',
    resourceId: null,
    before: null,
    after: { targets: data.targets.length },
    reason: 'initial seed',
  });
  return data;
}

function narrativeFor(s: IncidentSummary): string {
  const at = s.openedAt.slice(11, 16);
  const sources = s.sourcesAffected.length;
  const impact = s.impactObserved ? `Peak loss was ${s.peakLossPct ?? 0}%.` : 'No impact was observed.';
  return `At ${at} UTC AS${s.region.asn} appeared in the AS_PATH for ${s.prefixes.join(', ')} (${s.region.name}). ${sources} source${sources === 1 ? '' : 's'} moved to a new path. ${impact} (Mock narrative.)`;
}
