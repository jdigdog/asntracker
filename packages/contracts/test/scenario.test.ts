import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BgpStateInput,
  BgpUpdateInput,
  EVENT_SEVERITY,
  EventType,
  Hop,
  IncidentSummary,
  SampleInput,
  SeedFile,
  asHash,
  ipHash,
  planSeed,
} from '../src/index';
import { FIXTURES_DIR, WINDOW_SCENARIO, loadScenario } from '../fixtures/index';

const Scenario = z.object({
  synthetic: z.literal(true),
  description: z.string(),
  seed: SeedFile,
  targetId: z.string(),
  originLookup: z.array(z.object({ prefix: z.string(), origin: z.number(), from: z.string().nullable(), to: z.string().nullable() })),
  watchedPrefixes: z.array(z.object({ prefix: z.string(), parentRange: z.string(), regionId: z.string(), origin: z.string() })),
  paths: z.record(z.string(), z.object({ hops: z.array(Hop), ipHash: z.string(), asHash: z.string().nullable() })),
  samples: z.array(SampleInput.omit({ pathId: true }).extend({ key: z.string(), pathKey: z.string() })),
  bgpStates: z.array(BgpStateInput),
  bgpUpdates: z.array(BgpUpdateInput),
});
const ExpectedEvents = z.object({
  synthetic: z.literal(true),
  baselines: z.array(z.object({ sourceId: z.string(), targetId: z.string(), asHashes: z.array(z.string()) })),
  events: z.array(
    z.object({
      type: EventType,
      severity: z.string(),
      regionId: z.string(),
      sourceId: z.string().nullable(),
      targetId: z.string().nullable(),
      prefix: z.string().nullable(),
      occurredAt: z.iso.datetime(),
      sampleKey: z.string().nullable(),
    }),
  ),
});
const ExpectedIncidents = z.object({
  synthetic: z.literal(true),
  incidents: z.array(z.object({ anchorType: EventType, summary: IncidentSummary })),
});

const { scenario: rawScenario, expectedEvents: rawEvents, expectedIncidents: rawIncidents } = loadScenario();
const scenario = Scenario.parse(rawScenario);
const expectedEvents = ExpectedEvents.parse(rawEvents);
const expectedIncidents = ExpectedIncidents.parse(rawIncidents);
const settings = planSeed(scenario.seed, '2027-01-07T16:00:00Z').settings;

describe('window scenario fixture', () => {
  it('parses against the contract types', () => {
    expect(scenario.samples.length).toBeGreaterThan(300);
    expect(expectedIncidents.incidents).toHaveLength(2);
  });

  it('seeds cleanly with documentation values only', () => {
    const plan = planSeed(scenario.seed, '2027-01-07T16:00:00Z');
    expect(plan.targets.map((t) => t.id)).toEqual([scenario.targetId]);
    for (const r of plan.regions) expect(r.asn >= 64496 && r.asn <= 64511).toBe(true);
  });

  it('stores path hashes that match the canonical hash functions', async () => {
    for (const [key, p] of Object.entries(scenario.paths)) {
      expect(await ipHash(p.hops), key).toBe(p.ipHash);
      expect(await asHash(p.hops), key).toBe(p.asHash);
    }
  });

  it('has paths that share an IP sequence but differ in AS path (identity is ip_hash + as_hash)', () => {
    const a = scenario.paths['B1_before']!;
    const b = scenario.paths['B1_after']!;
    expect(a.ipHash).toBe(b.ipHash);
    expect(a.asHash).not.toBe(b.asHash);
  });

  it('includes ECMP baseline paths each above the min share, and silent hops on every path', () => {
    for (const b of expectedEvents.baselines) {
      const pre = scenario.samples.filter((s) => s.sourceId === b.sourceId && s.mode === 'baseline');
      for (const h of b.asHashes) {
        const share = pre.filter((s) => scenario.paths[s.pathKey]!.asHash === h).length / pre.length;
        expect(share).toBeGreaterThanOrEqual(settings['detect.baseline.min_share'] as number);
      }
    }
    expect(expectedEvents.baselines.some((b) => b.asHashes.length === 2)).toBe(true);
    for (const p of Object.values(scenario.paths)) expect(p.hops.some((h) => !h.answered)).toBe(true);
  });

  it('expected events reference real samples, use the severity table and are time-ordered', () => {
    const keys = new Set(scenario.samples.map((s) => s.key));
    let last = '';
    for (const e of expectedEvents.events) {
      expect(e.severity).toBe(EVENT_SEVERITY[e.type]);
      if (e.sampleKey) {
        expect(keys.has(e.sampleKey)).toBe(true);
        expect(scenario.samples.find((s) => s.key === e.sampleKey)!.measuredAt).toBe(e.occurredAt);
      }
      expect(e.occurredAt >= last).toBe(true);
      last = e.occurredAt;
    }
  });

  it('no LOSS event comes from a silent hop or an unreached target', () => {
    for (const e of expectedEvents.events.filter((x) => x.type === 'LOSS')) {
      const s = scenario.samples.find((x) => x.key === e.sampleKey)!;
      expect(s.reached).toBe(true);
      expect(s.lossPct).toBeGreaterThan(2);
    }
  });

  it('incidents group events within the configured gap and summaries agree with the events', () => {
    const gap = (settings['detect.incident.group_minutes'] as number) * 60_000;
    const quiet = (settings['detect.incident.close_quiet_minutes'] as number) * 60_000;
    const groups: (typeof expectedEvents.events)[] = [];
    for (const e of expectedEvents.events) {
      const g = groups.at(-1);
      if (g && Date.parse(e.occurredAt) - Date.parse(g.at(-1)!.occurredAt) <= gap) g.push(e);
      else groups.push([e]);
    }
    expect(groups).toHaveLength(expectedIncidents.incidents.length);
    groups.forEach((g, i) => {
      const { summary, anchorType } = expectedIncidents.incidents[i]!;
      expect(summary.openedAt).toBe(g[0]!.occurredAt);
      expect(Date.parse(summary.closedAt)).toBe(Date.parse(g.at(-1)!.occurredAt) + quiet);
      expect(summary.durationMinutes).toBe((Date.parse(summary.closedAt) - Date.parse(summary.openedAt)) / 60_000);
      const counts: Record<string, number> = {};
      for (const e of g) counts[e.type] = (counts[e.type] ?? 0) + 1;
      expect(summary.eventCounts).toEqual(counts);
      expect(g.some((e) => e.type === anchorType)).toBe(true);
      expect(summary.impactObserved).toBe(g.some((e) => ['LOSS', 'LATENCY', 'UNREACHABLE'].includes(e.type)));
    });
  });

  it('is up to date with scripts/build-scenario.ts', () => {
    const files = ['scenario.json', 'expected-events.json', 'expected-incidents.json'];
    const out = mkdtempSync(join(tmpdir(), 'scenario-'));
    execFileSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, '../scripts/build-scenario.ts'), '--out', out], { stdio: 'pipe' });
    for (const f of files) {
      expect(readFileSync(join(out, f), 'utf8'), `${f} is stale: run npm run fixtures:scenario`).toBe(readFileSync(join(FIXTURES_DIR, WINDOW_SCENARIO, f), 'utf8'));
    }
  });
});
