import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SETTING_KEYS, SeedFile, planSeed, settingsDefaults } from '../src/index';
import { createTestDb, migrationFiles } from '../src/testing/index';

const REQUIRED_TABLES = [
  'campaigns', 'regions', 'targets', 'sources', 'paths', 'samples', 'bgp_state', 'bgp_updates', 'events', 'incidents', 'settings', 'audit_log',
  'watched_prefixes', 'coverage_gaps', 'measurements', 'baselines', 'seed_runs',
  'lookup_quota', 'asn_sightings',
];

const seed = JSON.parse(readFileSync(join(import.meta.dirname, '../../../seed/campaign-1.json'), 'utf8'));

describe('migrations', () => {
  it('are numbered and apply cleanly to an empty database', () => {
    const files = migrationFiles();
    expect(files.map((f) => f.name)).toEqual([...files.map((f) => f.name)].sort());
    const db = createTestDb();
    const tables = (db.sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as { name: string }[]).map((r) => r.name);
    expect(tables.sort()).toEqual([...REQUIRED_TABLES].sort());
  });

  it('enforce foreign keys like D1', () => {
    const db = createTestDb();
    expect(() => db.sqlite.prepare(`INSERT INTO regions (id, campaign_id, name, aws_region, asn, window_start, window_end) VALUES ('r', 'missing', 'R', 'x', 1, 'a', 'b')`).run()).toThrow();
  });
});

describe('seed plan', () => {
  it('validates the campaign seed file', () => {
    expect(SeedFile.safeParse(seed).success).toBe(true);
  });

  it('produces 22 regions, 20 targets in learning, 22 primary and 10 fallback sources', () => {
    const plan = planSeed(seed, '2026-12-18T00:00:00Z');
    expect(plan.campaign.id).toBe(seed.campaign.id);
    expect(plan.regions).toHaveLength(22);
    expect(plan.targets).toHaveLength(20);
    expect(plan.targets.every((t) => t.state === 'learning' && t.port === 3478 && t.protocol === 'TCP')).toBe(true);
    expect(plan.sources.filter((s) => s.fallbackFor === null)).toHaveLength(22);
    expect(plan.sources.filter((s) => s.fallbackFor !== null)).toHaveLength(10);
    const ids = new Set(plan.sources.map((s) => s.id));
    for (const s of plan.sources) if (s.fallbackFor) expect(ids.has(s.fallbackFor)).toBe(true);
  });

  it('merges defaults under seed values and covers every known setting key', () => {
    const plan = planSeed(seed, '2026-12-18T00:00:00Z');
    expect(Object.keys(plan.settings).sort()).toEqual([...SETTING_KEYS].sort());
    for (const [k, v] of Object.entries(seed.settings)) expect(plan.settings[k]).toEqual(v);
    for (const k of Object.keys(settingsDefaults())) expect(k in seed.settings).toBe(false);
  });

  it('is deterministic', () => {
    expect(planSeed(seed, '2026-12-18T00:00:00Z')).toEqual(planSeed(seed, '2026-12-18T00:00:00Z'));
  });

  it('rejects a seed with an inverted window', () => {
    const bad = structuredClone(seed);
    bad.regions[0].window_end = bad.regions[0].window_start;
    expect(() => planSeed(bad, '2026-12-18T00:00:00Z')).toThrow(/window_end/);
  });
});
