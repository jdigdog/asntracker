import { DAY, HOUR } from './time';

export type Resolution = 'raw' | '5m' | '1h';

/**
 * Resolution for a visible range. Charts ask only for the range on screen, at a resolution that
 * keeps a lane to a few thousand points at the window cadence; never full history.
 */
/** Longest range shown at raw resolution, and at 5-minute buckets. */
export const RAW_MAX_HOURS = 24;
export const FIVE_MIN_MAX_DAYS = 7;

export function chooseResolution(from: string, to: string): Resolution {
  const span = Date.parse(to) - Date.parse(from);
  if (span <= RAW_MAX_HOURS * HOUR) return 'raw';
  if (span <= FIVE_MIN_MAX_DAYS * DAY) return '5m';
  return '1h';
}
