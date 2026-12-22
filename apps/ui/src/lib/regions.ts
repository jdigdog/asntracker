import type { Region } from '@routemon/contracts';

/** Direction words in cloud region codes and their one- or two-letter forms. */
const DIRECTIONS: Record<string, string> = {
  north: 'N',
  south: 'S',
  east: 'E',
  west: 'W',
  central: 'C',
  northeast: 'NE',
  northwest: 'NW',
  southeast: 'SE',
  southwest: 'SW',
};

/**
 * Short form of a cloud region code, the way operators write it: geography prefix, direction
 * letters and number, upper case ("xx-south-1" becomes "XXS1", "xx-northeast-2" "XXNE2"). Derived
 * from the code itself, so no region is named in code.
 */
export function regionShortCode(code: string): string {
  return code
    .split('-')
    .map((p) => DIRECTIONS[p] ?? p.toUpperCase())
    .join('');
}

/** "XXNE2 (AS<number>)": the short region code with the region's future AS number in brackets. */
export function regionLabel(r: Pick<Region, 'awsRegion' | 'asn'>): string {
  return `${regionShortCode(r.awsRegion)} (AS${r.asn})`;
}
