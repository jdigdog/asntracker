import { isDue, regionModes, type ProbeLimits, type Region, type RegionMode, type Settings } from '@routemon/contracts';

/**
 * Cadence planning and the budget guard. Pure functions: the scheduler feeds them rows,
 * settings and the provider's reported limits, and turns the result into queue messages.
 *
 * Every mode probes from all sources ("full mesh" over sources); the mode decides how often
 * each region's targets are probed:
 *   baseline  every cadence.baseline.mtr_minutes
 *   window    every cadence.window.mtr_minutes  (window start - margin .. window end + margin)
 *   settle    every cadence.settle.mtr_minutes  (after the window, for cadence.settle.hours)
 * A region in window or settle mode replaces its baseline rounds; it is never probed twice in
 * one tick.
 */

export type CadenceSettings = Pick<
  Settings,
  | 'cadence.baseline.mtr_minutes'
  | 'cadence.window.mtr_minutes'
  | 'cadence.window.margin_minutes'
  | 'cadence.settle.mtr_minutes'
  | 'cadence.settle.hours'
  | 'budget.globalping.hourly_cap'
>;

export function modePeriod(mode: RegionMode, s: CadenceSettings): number {
  switch (mode) {
    case 'window':
      return s['cadence.window.mtr_minutes'];
    case 'settle':
      return s['cadence.settle.mtr_minutes'];
    default:
      return s['cadence.baseline.mtr_minutes'];
  }
}

/** Tests per hour for `targets` targets probed from `sources` sources every `period` minutes. */
export const hourlyTests = (targets: number, sources: number, period: number) => (targets * sources * 60) / period;

export interface RegionLoad {
  regionId: string;
  mode: RegionMode;
  /** Targets the scheduler would probe in this region. */
  targets: number;
  windowStart: string;
}

export interface RegionGrant {
  regionId: string;
  mode: RegionMode;
  /** Period the mode asks for. */
  wantedMinutes: number;
  /** Period the budget allows. Equal to wantedMinutes when not degraded. */
  grantedMinutes: number;
}

export interface BudgetDecision {
  grants: Map<string, RegionGrant>;
  /** Tests per hour at the granted periods. */
  demandPerHour: number;
  /** Tests per hour if every region ran at its wanted period. */
  wantedPerHour: number;
  /** min(configured cap, provider hourly limit). */
  effectiveCap: number;
  configuredCap: number;
  providerLimitPerHour: number | null;
  /** Regions whose cadence was stretched or dropped to baseline. */
  degraded: RegionGrant[];
  /** True when baseline alone is above the effective cap (baseline is never reduced). */
  baselineOverCap: boolean;
}

/** Periods to try for a degraded region: the wanted one, then each divisor of the baseline period. */
function candidatePeriods(wanted: number, baseline: number): number[] {
  const out = new Set<number>([wanted]);
  for (let p = wanted + 1; p < baseline; p++) if (baseline % p === 0) out.add(p);
  return [...out].filter((p) => p < baseline).sort((a, b) => a - b);
}

const PRIORITY: Record<RegionMode, number> = { window: 0, settle: 1, baseline: 2 };

/**
 * Budget guard. Baseline cadence for every target is the floor and always runs. Regions in
 * window mode, then settle mode (earliest window first), get their faster cadence while the
 * projected tests per hour stay within the effective cap: the configured cap, lowered to the
 * provider's own hourly limit when it reports one. A region that does not fit gets the fastest
 * cadence that does, down to baseline.
 */
export function applyBudget(
  regions: readonly RegionLoad[],
  sources: number,
  settings: CadenceSettings,
  limits: ProbeLimits | null,
  /** False when the provider's limits are unknown: no region gets more than baseline cadence. */
  allowElevated = true,
): BudgetDecision {
  const baseline = settings['cadence.baseline.mtr_minutes'];
  const configuredCap = settings['budget.globalping.hourly_cap'];
  // Prepaid credits are spent once the hourly limit is used up, so they raise what the
  // provider allows this hour. The configured cap still bounds spend per hour.
  const providerLimitPerHour = limits && limits.limitPerHour > 0 ? limits.limitPerHour + creditsOf(limits) : null;
  const effectiveCap = providerLimitPerHour === null ? configuredCap : Math.min(configuredCap, providerLimitPerHour);

  const grants = new Map<string, RegionGrant>();
  let demand = 0;
  let wantedPerHour = 0;
  for (const r of regions) {
    const wanted = modePeriod(r.mode, settings);
    grants.set(r.regionId, { regionId: r.regionId, mode: r.mode, wantedMinutes: wanted, grantedMinutes: Math.max(wanted, baseline) });
    demand += hourlyTests(r.targets, sources, Math.max(wanted, baseline));
    wantedPerHour += hourlyTests(r.targets, sources, wanted);
  }
  const baselineOverCap = demand > effectiveCap;

  const elevated = regions
    .filter(() => allowElevated)
    .filter((r) => r.mode !== 'baseline' && modePeriod(r.mode, settings) < baseline)
    .sort((a, b) => PRIORITY[a.mode] - PRIORITY[b.mode] || a.windowStart.localeCompare(b.windowStart) || a.regionId.localeCompare(b.regionId));
  for (const r of elevated) {
    const grant = grants.get(r.regionId)!;
    const floor = hourlyTests(r.targets, sources, baseline);
    for (const p of candidatePeriods(grant.wantedMinutes, baseline)) {
      const extra = hourlyTests(r.targets, sources, p) - floor;
      if (demand + extra <= effectiveCap) {
        grant.grantedMinutes = p;
        demand += extra;
        break;
      }
    }
  }
  const degraded = [...grants.values()].filter((g) => g.grantedMinutes > g.wantedMinutes);
  return { grants, demandPerHour: demand, wantedPerHour, effectiveCap, configuredCap, providerLimitPerHour, degraded, baselineOverCap };
}

export interface TargetLike {
  id: string;
  regionId: string;
}

export interface DueTarget<T extends TargetLike> {
  target: T;
  mode: RegionMode;
  /** True when the target would not be due at baseline cadence this tick. */
  elevated: boolean;
}

/** Targets due at `at` under the granted periods. Targets of disabled or unknown regions are skipped. */
export function dueTargets<T extends TargetLike>(
  targets: readonly T[],
  modes: ReadonlyMap<string, RegionMode>,
  grants: ReadonlyMap<string, RegionGrant>,
  settings: CadenceSettings,
  at: Date,
): DueTarget<T>[] {
  const baseline = settings['cadence.baseline.mtr_minutes'];
  const out: DueTarget<T>[] = [];
  for (const target of targets) {
    const mode = modes.get(target.regionId);
    if (mode === undefined) continue;
    const period = grants.get(target.regionId)?.grantedMinutes ?? modePeriod(mode, settings);
    if (isDue(at, period)) out.push({ target, mode, elevated: !isDue(at, baseline) });
  }
  return out;
}

/** Prepaid tests the provider reports, 0 when none or not reported. */
export function creditsOf(limits: ProbeLimits): number {
  return limits.creditsRemaining ?? 0;
}

/** Per-region loads for the budget guard. */
export function regionLoads(
  regions: readonly Pick<Region, 'id' | 'windowStart' | 'windowEnd' | 'enabled'>[],
  targets: readonly TargetLike[],
  at: Date,
  settings: CadenceSettings,
): { modes: Map<string, RegionMode>; loads: RegionLoad[] } {
  const modes = regionModes(regions, at, settings);
  const counts = new Map<string, number>();
  for (const t of targets) counts.set(t.regionId, (counts.get(t.regionId) ?? 0) + 1);
  const loads = regions
    .filter((r) => modes.has(r.id))
    .map((r) => ({ regionId: r.id, mode: modes.get(r.id)!, targets: counts.get(r.id) ?? 0, windowStart: r.windowStart }));
  return { modes, loads };
}

/**
 * Everything due at one tick: modes, the budget decision and the due targets. When the
 * provider reports fewer tests remaining than this tick needs, elevated rounds are dropped for
 * this tick (baseline rounds still go out and are retried on rate limiting).
 */
export function planTick<T extends TargetLike>(input: {
  at: Date;
  regions: readonly Pick<Region, 'id' | 'windowStart' | 'windowEnd' | 'enabled'>[];
  targets: readonly T[];
  sources: number;
  settings: CadenceSettings;
  limits: ProbeLimits | null;
  allowElevated?: boolean;
}): { modes: Map<string, RegionMode>; decision: BudgetDecision; due: DueTarget<T>[]; droppedForRemaining: DueTarget<T>[] } {
  const { modes, loads } = regionLoads(input.regions, input.targets, input.at, input.settings);
  const decision = applyBudget(loads, input.sources, input.settings, input.limits, input.allowElevated ?? true);
  let due = dueTargets(input.targets, modes, decision.grants, input.settings, input.at);
  let droppedForRemaining: DueTarget<T>[] = [];
  if (input.limits && due.length * input.sources > input.limits.remaining + creditsOf(input.limits)) {
    droppedForRemaining = due.filter((d) => d.elevated);
    due = due.filter((d) => !d.elevated);
  }
  return { modes, decision, due, droppedForRemaining };
}
