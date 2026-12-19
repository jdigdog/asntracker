/** Time helpers. Everything is UTC and shown with a UTC suffix. */

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Milliseconds for an ISO timestamp. Compare times with this, never as strings: the API may
 * send the same instant as 2027-01-09T17:00:00Z or 2027-01-09T17:00:00.000Z.
 */
export const ms = (iso: string): number => Date.parse(iso);

/** Sort comparator for ISO timestamps, oldest first. */
export const byTime = (a: string, b: string): number => Date.parse(a) - Date.parse(b);

export function toIso(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

/** 2027-01-09 17:03 UTC */
export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '\u2014';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** 17:03:30 */
export function fmtClock(iso: string): string {
  const d = new Date(iso);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export function fmtDuration(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return '\u2014';
  if (minutes < 1) return `${Math.round(minutes * 60)} s`;
  if (minutes < 120) return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} min`;
  return `${(minutes / 60).toFixed(1)} h`;
}

export function minutesBetween(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  return (Date.parse(b) - Date.parse(a)) / MINUTE;
}

/** Value for <input type="datetime-local">, read as UTC. */
export function toInputValue(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function fromInputValue(v: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const ms = Date.parse(`${v}:00Z`);
  return Number.isNaN(ms) ? null : toIso(ms);
}

export function fmtPct(v: number | null | undefined): string {
  return v === null || v === undefined ? '\u2014' : `${Number.isInteger(v) ? v : v.toFixed(1)}%`;
}

export function fmtMs(v: number | null | undefined): string {
  return v === null || v === undefined ? '\u2014' : `${v.toFixed(1)} ms`;
}
