import type { Region, RegionMode } from './domain/region';
import type { Settings } from './domain/settings';

type CadenceSettings = Pick<Settings, 'cadence.window.margin_minutes' | 'cadence.settle.hours'>;

const MINUTE = 60_000;

/**
 * Mode of one region at an instant.
 * - window:   windowStart - margin <= now <= windowEnd + margin
 * - settle:   windowEnd + margin < now <= windowEnd + settle hours
 * - baseline: otherwise
 */
export function regionMode(region: Pick<Region, 'windowStart' | 'windowEnd'>, now: Date, settings: CadenceSettings): RegionMode {
  const t = now.getTime();
  const start = Date.parse(region.windowStart);
  const end = Date.parse(region.windowEnd);
  const margin = settings['cadence.window.margin_minutes'] * MINUTE;
  const settle = settings['cadence.settle.hours'] * 60 * MINUTE;
  if (t >= start - margin && t <= end + margin) return 'window';
  if (t > end + margin && t <= end + settle) return 'settle';
  return 'baseline';
}

/** Modes for every enabled region. */
export function regionModes<R extends Pick<Region, 'id' | 'windowStart' | 'windowEnd' | 'enabled'>>(
  regions: readonly R[],
  now: Date,
  settings: CadenceSettings,
): Map<string, RegionMode> {
  const out = new Map<string, RegionMode>();
  for (const r of regions) if (r.enabled) out.set(r.id, regionMode(r, now, settings));
  return out;
}

/**
 * True when a job with the given period (minutes) is due at `now`, aligned to the epoch so every
 * isolate agrees. Cron fires once a minute; minute-aligned periods give exact cadence.
 */
export function isDue(now: Date, periodMinutes: number): boolean {
  if (periodMinutes <= 0) return false;
  const minutes = Math.floor(now.getTime() / MINUTE);
  return minutes % periodMinutes === 0;
}
