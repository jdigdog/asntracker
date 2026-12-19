import { DAY, HOUR } from './time';

export type Resolution = 'raw' | '5m' | '1h';

/**
 * Resolution for a visible range. Charts ask only for the range on screen, at a resolution that
 * keeps a lane to a few thousand points at the window cadence; never full history.
 */
export function chooseResolution(from: string, to: string): Resolution {
  const span = Date.parse(to) - Date.parse(from);
  if (span <= 24 * HOUR) return 'raw';
  if (span <= 7 * DAY) return '5m';
  return '1h';
}

/** Default maximum range, matching api.max_range_hours; the API answers range_too_large past its own value. */
export const MAX_RANGE_HOURS = 168;
