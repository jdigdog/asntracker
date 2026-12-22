import { readFileSync } from 'node:fs';
import { planSeed, validateSettings, type ProbeLimits, type RegionMode } from '@routemon/contracts';
import { describe, expect, it } from 'vitest';
import { applyBudget, hourlyTests, planTick, type CadenceSettings, type RegionLoad } from './cadence';

const SEED = JSON.parse(readFileSync(new URL('../../../../../seed/campaign-1.json', import.meta.url), 'utf8')) as unknown;
const plan = planSeed(SEED, '2026-12-18T00:00:00Z');
const settings = validateSettings(plan.settings);
const SOURCES = plan.sources.filter((s) => s.fallbackFor === null).length;
const regionByName = (name: string) => plan.regions.find((r) => r.name === name)!;

const UNLIMITED: ProbeLimits = { remaining: 1_000_000, limitPerHour: 1_000_000, resetAt: null };

type Counts = Record<RegionMode, number>;

/** Runs the scheduler's planning for every minute of one UTC day and counts measurements per mode. */
function simulateDay(day: string, s: CadenceSettings = settings, limits: ProbeLimits | null = UNLIMITED) {
  const measurements: Counts = { baseline: 0, window: 0, settle: 0 };
  const perTarget = new Map<string, Counts>();
  const testsPerHour = new Array<number>(24).fill(0);
  const start = Date.parse(`${day}T00:00:00Z`);
  for (let minute = 0; minute < 1440; minute++) {
    const at = new Date(start + minute * 60_000);
    const { due } = planTick({ at, regions: plan.regions, targets: plan.targets, sources: SOURCES, settings: s, limits });
    for (const d of due) {
      measurements[d.mode] += 1;
      const c = perTarget.get(d.target.id) ?? { baseline: 0, window: 0, settle: 0 };
      c[d.mode] += 1;
      perTarget.set(d.target.id, c);
      testsPerHour[Math.floor(minute / 60)]! += SOURCES;
    }
  }
  const targetOf = (name: string) => perTarget.get(plan.targets.find((t) => t.regionId === regionByName(name).id)!.id);
  return { measurements, tests: SOURCES * (measurements.baseline + measurements.window + measurements.settle), testsPerHour, targetOf };
}

describe('seed shape assumed by the budget numbers', () => {
  it('has 22 source slots and 20 targets: 440 tests per full-mesh round', () => {
    expect(SOURCES).toBe(22);
    expect(plan.targets).toHaveLength(20);
    expect(hourlyTests(plan.targets.length, SOURCES, settings['cadence.baseline.mtr_minutes'])).toBe(440);
  });
});

describe('simulated day of cron ticks', () => {
  it('baseline day: one full-mesh round per hour', () => {
    const day = simulateDay('2026-12-24');
    expect(day.measurements).toEqual({ baseline: 480, window: 0, settle: 0 });
    expect(day.tests).toBe(10_560);
    expect(Math.max(...day.testsPerHour)).toBe(440);
  });

  it('window day (first Sunday): window watch every 2 minutes, then settle every 30', () => {
    const day = simulateDay('2027-01-09');
    // Per window region: 4 hours of window mode (window +-1 h) at 2 minutes = 121 rounds.
    expect(day.targetOf('Seoul')).toEqual({ baseline: 16, window: 121, settle: 7 });
    expect(day.targetOf('Singapore')).toEqual({ baseline: 17, window: 121, settle: 5 });
    expect(day.targetOf('Mumbai')).toEqual({ baseline: 20, window: 121, settle: 0 });
    expect(day.measurements).toEqual({ baseline: 461, window: 363, settle: 12 });
    expect(day.tests).toBe(836 * 22);
  });

  it('settle day (day after): settle every 30 minutes for 24 hours after each window', () => {
    const day = simulateDay('2027-01-10');
    expect(day.targetOf('Seoul')).toEqual({ baseline: 4, window: 0, settle: 39 });
    expect(day.targetOf('Sao Paulo')).toEqual({ baseline: 4, window: 121, settle: 31 });
    expect(day.measurements).toEqual({ baseline: 396, window: 121, settle: 157 });
  });

  it('busiest hour of the campaign fits the seeded cap only without the provider limit', () => {
    // 2027-01-17 01:00-03:00: four regions in window mode at once.
    const day = simulateDay('2027-01-17');
    expect(Math.max(...day.testsPerHour)).toBeGreaterThan(2_900);
    expect(Math.max(...day.testsPerHour)).toBeLessThanOrEqual(settings['budget.globalping.hourly_cap']);
  });
});

describe('budget guard', () => {
  const load = (regionId: string, mode: RegionMode, windowStart = '2027-01-09T17:00:00Z'): RegionLoad => ({ regionId, mode, targets: 1, windowStart });
  const twenty = (modes: Record<string, RegionMode> = {}) =>
    Array.from({ length: 20 }, (_, i) => load(`r${String(i).padStart(2, '0')}`, modes[`r${String(i).padStart(2, '0')}`] ?? 'baseline'));

  it('cap reached: window and settle regions drop to baseline cadence', () => {
    const capped = { ...settings, 'budget.globalping.hourly_cap': 440 };
    const d = applyBudget(twenty({ r00: 'window', r01: 'settle' }), 22, capped, null);
    expect(d.grants.get('r00')!.grantedMinutes).toBe(60);
    expect(d.grants.get('r01')!.grantedMinutes).toBe(60);
    expect(d.degraded.map((g) => g.regionId).sort()).toEqual(['r00', 'r01']);
    expect(d.demandPerHour).toBe(440);
  });

  it('acts on the provider limit when it is lower than the configured cap', () => {
    // Seeded cap 3000, but the provider allows 500 an hour: 60 spare tests after baseline.
    const limits: ProbeLimits = { remaining: 500, limitPerHour: 500, resetAt: null };
    const d = applyBudget(twenty({ r00: 'window', r01: 'window' }), 22, settings, limits);
    expect(d.effectiveCap).toBe(500);
    expect(d.wantedPerHour).toBe(440 + 2 * (660 - 22));
    // First window region stretched to the fastest cadence that fits (20 min: +44/h), the second
    // has 16 tests left, too few for even 30 min (+22/h), so it stays at baseline.
    expect(d.grants.get('r00')!.grantedMinutes).toBe(20);
    expect(d.grants.get('r01')!.grantedMinutes).toBe(60);
    expect(d.demandPerHour).toBe(484);
  });

  it('adds prepaid credits to the provider allowance, still bounded by the configured cap', () => {
    const withCredits: ProbeLimits = { remaining: 500, limitPerHour: 500, resetAt: null, creditsRemaining: 75_000 };
    const d = applyBudget(twenty({ r00: 'window', r01: 'window' }), 22, settings, withCredits);
    expect(d.providerLimitPerHour).toBe(75_500);
    expect(d.effectiveCap).toBe(3000);
    expect(d.degraded).toEqual([]);
    expect(d.grants.get('r00')!.grantedMinutes).toBe(2);
    expect(d.grants.get('r01')!.grantedMinutes).toBe(2);
    // A small pool covers only part of the speed-up.
    const few: ProbeLimits = { ...withCredits, creditsRemaining: 700 };
    const e = applyBudget(twenty({ r00: 'window', r01: 'window' }), 22, settings, few);
    expect(e.effectiveCap).toBe(1200);
    expect(e.grants.get('r00')!.grantedMinutes).toBe(2);
    expect(e.grants.get('r01')!.grantedMinutes).toBeGreaterThan(2);
    // Null credits behave like none.
    expect(applyBudget(twenty({ r00: 'window' }), 22, settings, { ...withCredits, creditsRemaining: null }).effectiveCap).toBe(500);
  });

  it('unknown provider limits: no region gets more than baseline cadence', () => {
    const d = applyBudget(twenty({ r00: 'window', r01: 'settle' }), 22, settings, null, false);
    expect(d.grants.get('r00')!.grantedMinutes).toBe(60);
    expect(d.grants.get('r01')!.grantedMinutes).toBe(60);
    expect(d.demandPerHour).toBe(440);
  });

  it('gives windows priority over settle, earliest window first', () => {
    const regions = [load('settle', 'settle', '2027-01-01T00:00:00Z'), load('late', 'window', '2027-01-09T19:00:00Z'), load('early', 'window', '2027-01-09T17:00:00Z')];
    const d = applyBudget(regions, 22, { ...settings, 'budget.globalping.hourly_cap': 66 + 638 }, null);
    expect(d.grants.get('early')!.grantedMinutes).toBe(2);
    expect(d.grants.get('late')!.grantedMinutes).toBe(60);
    expect(d.grants.get('settle')!.grantedMinutes).toBe(60);
  });

  it('within the cap nothing is degraded', () => {
    const d = applyBudget(twenty({ r00: 'window', r01: 'window', r02: 'window', r03: 'settle' }), 22, settings, UNLIMITED);
    expect(d.degraded).toEqual([]);
    expect(d.demandPerHour).toBe(440 + 3 * 638 + 22);
  });

  it('flags a baseline that alone exceeds the cap but still runs it', () => {
    const d = applyBudget(twenty(), 22, { ...settings, 'budget.globalping.hourly_cap': 100 }, null);
    expect(d.baselineOverCap).toBe(true);
    expect(d.demandPerHour).toBe(440);
  });

  it('drops elevated rounds for the tick when the provider has fewer tests remaining than needed', () => {
    const seoul = regionByName('Seoul');
    const at = new Date(Date.parse(seoul.windowStart) + 2 * 60_000);
    const low: ProbeLimits = { remaining: 10, limitPerHour: 1_000_000, resetAt: null };
    const r = planTick({ at, regions: plan.regions, targets: plan.targets, sources: SOURCES, settings, limits: low });
    expect(r.due).toEqual([]);
    expect(r.droppedForRemaining.map((d) => d.mode)).toContain('window');
    // A baseline round is never dropped: it goes out and is retried on rate limiting.
    const top = new Date('2026-12-24T05:00:00Z');
    expect(planTick({ at: top, regions: plan.regions, targets: plan.targets, sources: SOURCES, settings, limits: low }).due).toHaveLength(20);
  });

  it('elevated rounds go out when the hourly allowance is spent but credits remain', () => {
    const seoul = regionByName('Seoul');
    const at = new Date(Date.parse(seoul.windowStart) + 2 * 60_000);
    const spent: ProbeLimits = { remaining: 0, limitPerHour: 500, resetAt: null, creditsRemaining: 5000 };
    const r = planTick({ at, regions: plan.regions, targets: plan.targets, sources: SOURCES, settings, limits: spent });
    expect(r.droppedForRemaining).toEqual([]);
    expect(r.due.map((d) => d.mode)).toContain('window');
  });

  it('a pool too small for the tick drops elevated rounds and keeps baseline', () => {
    const seoul = regionByName('Seoul');
    const at = new Date(Date.parse(seoul.windowStart) + 2 * 60_000);
    // A large hourly limit isolates the per-tick check: the hour allows the window, this tick does not.
    const tiny: ProbeLimits = { remaining: 0, limitPerHour: 1_000_000, resetAt: null, creditsRemaining: 5 };
    const r = planTick({ at, regions: plan.regions, targets: plan.targets, sources: SOURCES, settings, limits: tiny });
    expect(r.due).toEqual([]);
    expect(r.droppedForRemaining.map((d) => d.mode)).toContain('window');
    const top = new Date('2026-12-24T05:00:00Z');
    expect(planTick({ at: top, regions: plan.regions, targets: plan.targets, sources: SOURCES, settings, limits: tiny }).due).toHaveLength(20);
  });

  it('simulated window day with credits runs every window round', () => {
    const credited: ProbeLimits = { remaining: 500, limitPerHour: 500, resetAt: null, creditsRemaining: 75_000 };
    const day = simulateDay('2027-01-09', settings, credited);
    const unlimited = simulateDay('2027-01-09');
    expect(day.measurements.window).toBe(unlimited.measurements.window);
    expect(Math.max(...day.testsPerHour)).toBeLessThanOrEqual(settings['budget.globalping.hourly_cap']);
  });

  it('simulated window day under the free 500/h allowance', () => {
    const free: ProbeLimits = { remaining: 500, limitPerHour: 500, resetAt: null };
    const day = simulateDay('2027-01-09', settings, free);
    expect(Math.max(...day.testsPerHour)).toBeLessThanOrEqual(500);
    expect(day.measurements.window).toBeLessThan(363);
  });
});
