/** Text formatting shared by the template sentences and the report draft. All UTC. */

const pad = (n: number) => String(n).padStart(2, '0');

/** "2027-01-09". */
export function utcDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** "17:03 UTC", or "17:16:30 UTC" when the instant has seconds. */
export function utcTime(iso: string): string {
  const d = new Date(iso);
  const hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return d.getUTCSeconds() === 0 ? `${hm} UTC` : `${hm}:${pad(d.getUTCSeconds())} UTC`;
}

/** "2027-01-09 17:03 UTC". */
export const utcDateTime = (iso: string) => `${utcDate(iso)} ${utcTime(iso)}`;

/** "17:03 UTC to 17:16:30 UTC on 2027-01-09", with both dates when the span crosses midnight. */
export function utcSpan(from: string, to: string): string {
  return utcDate(from) === utcDate(to) ? `${utcTime(from)} to ${utcTime(to)} on ${utcDate(from)}` : `${utcDateTime(from)} to ${utcDateTime(to)}`;
}

/** Numbers as written in the input (no rounding, so the grounding check finds them). */
export const num = (n: number) => String(n);

export const asn = (n: number) => `AS${n}`;

export function list(items: readonly string[], max = 3, more = 'others'): string {
  if (items.length === 0) return '';
  const shown = items.slice(0, max);
  const tail = items.length > max ? [...shown, more] : shown;
  if (tail.length === 1) return tail[0]!;
  return `${tail.slice(0, -1).join(', ')} and ${tail.at(-1)}`;
}

export function sameSet(a: readonly number[], b: readonly number[]): boolean {
  const x = [...new Set(a)].sort((p, q) => p - q);
  const y = [...new Set(b)].sort((p, q) => p - q);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}
