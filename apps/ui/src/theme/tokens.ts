import type { AsnRole, api } from '@routemon/contracts';
import type { GlossaryTerm } from '../lib/glossary';

/**
 * Colour tokens for both themes. CSS custom properties and chart options both read from here,
 * and a test checks every text and state pair against WCAG AA contrast.
 */

export type ThemeName = 'light' | 'dark';

/**
 * Mesh cell states as the UI shows them. The API's path_shifted is split by the cell's
 * onRegionAsn flag: a shift onto a path through the region ASN is the migration doing what it
 * should ("On new ASN"); a shift onto a path whose networks are known and do not include it
 * ("Shifted elsewhere") is worth a look; a shift whose path has no hop networks yet (enrichment
 * lagging, onRegionAsn null) is neither, and reads "Shifted, networks pending".
 */
export type CellState = Exclude<api.MeshCellState, 'path_shifted'> | 'on_region_asn' | 'shifted_elsewhere' | 'shifted_pending';

/** The display state of a mesh cell (no cell reads as no data). */
export function displayState(cell: Pick<api.MeshCell, 'state' | 'onRegionAsn'> | undefined): CellState {
  if (!cell) return 'no_data';
  if (cell.state === 'path_shifted') {
    if (cell.onRegionAsn === true) return 'on_region_asn';
    return cell.onRegionAsn === false ? 'shifted_elsewhere' : 'shifted_pending';
  }
  return cell.state;
}

export interface StateColours {
  fill: string;
  ink: string;
}

export interface Theme {
  name: ThemeName;
  bg: string;
  surface: string;
  surfaceAlt: string;
  text: string;
  textMuted: string;
  border: string;
  link: string;
  focus: string;
  accent: string;
  accentInk: string;
  danger: string;
  ok: string;
  warn: string;
  /** Window shading in charts and the scrubber. */
  window: string;
  /** Coverage gap shading. */
  gap: string;
  added: StateColours;
  removed: StateColours;
  changed: StateColours;
  /**
   * Mesh cell states. Calm states (unchanged, on new ASN, shifted elsewhere, shifted with
   * networks pending, no data, learning)
   * are pale so that the problem states (degraded, unreachable) are the only saturated colours
   * on the page.
   */
  states: Record<CellState, StateColours>;
  /** Distinct-path palette; every entry has 3:1 contrast with the surface. */
  paths: string[];
  /**
   * Network colours by campaign role (graphics, 3:1 with the surface). The region ASN is always
   * `ok`; these two are reserved for their role, and transit networks take the other path
   * palette entries (see lib/asnColours.ts).
   */
  asnRoles: { excluded_source: string; probe_network: string };
  /** Loss bars and RTT lines. */
  loss: string;
  rtt: string;
}

export const THEMES: Record<ThemeName, Theme> = {
  light: {
    name: 'light',
    bg: '#f4f6f8',
    surface: '#ffffff',
    surfaceAlt: '#eef1f5',
    text: '#1b1f24',
    textMuted: '#4b5563',
    border: '#7b8492',
    link: '#0b57d0',
    focus: '#0b57d0',
    accent: '#0b57d0',
    accentInk: '#ffffff',
    danger: '#b3261e',
    ok: '#1e6b34',
    warn: '#8a5300',
    window: 'rgba(11, 87, 208, 0.10)',
    gap: 'rgba(75, 85, 99, 0.18)',
    added: { fill: '#d7f5dd', ink: '#14532d' },
    removed: { fill: '#fde2e1', ink: '#7f1d1d' },
    changed: { fill: '#fff1c2', ink: '#713f12' },
    states: {
      unchanged: { fill: '#dcefdf', ink: '#14532d' },
      on_region_asn: { fill: '#d6e4fb', ink: '#0b3d91' },
      shifted_elsewhere: { fill: '#f2e8d5', ink: '#5a3e0a' },
      shifted_pending: { fill: '#dcefee', ink: '#134e4a' },
      degraded: { fill: '#f6b73c', ink: '#1b1f24' },
      unreachable: { fill: '#b3261e', ink: '#ffffff' },
      no_data: { fill: '#eef0f3', ink: '#3b4350' },
      learning: { fill: '#f0e8f7', ink: '#5b1a87' },
    },
    paths: ['#1557b0', '#c2410c', '#2e7d32', '#7b1fa2', '#00796b', '#ad1457', '#6d4c41', '#455a64'],
    asnRoles: { excluded_source: '#6d4c41', probe_network: '#455a64' },
    loss: '#b3261e',
    rtt: '#1b1f24',
  },
  dark: {
    name: 'dark',
    bg: '#0f1115',
    surface: '#171a20',
    surfaceAlt: '#20242c',
    text: '#e7e9ed',
    textMuted: '#a9b1bd',
    border: '#7d8796',
    link: '#8ab4ff',
    focus: '#8ab4ff',
    accent: '#8ab4ff',
    accentInk: '#0f1115',
    danger: '#ff8a80',
    ok: '#81c995',
    warn: '#fdd663',
    window: 'rgba(138, 180, 255, 0.14)',
    gap: 'rgba(169, 177, 189, 0.20)',
    added: { fill: '#173d24', ink: '#b9f6ca' },
    removed: { fill: '#4a1b1b', ink: '#ffcdd2' },
    changed: { fill: '#4a3a10', ink: '#ffe9a8' },
    states: {
      unchanged: { fill: '#1d3a26', ink: '#b9f0c8' },
      on_region_asn: { fill: '#1c2f52', ink: '#c4d9ff' },
      shifted_elsewhere: { fill: '#3a3222', ink: '#f0dcb4' },
      shifted_pending: { fill: '#173634', ink: '#b8ebe5' },
      degraded: { fill: '#fdd663', ink: '#0f1115' },
      unreachable: { fill: '#ff8a80', ink: '#0f1115' },
      no_data: { fill: '#2a2f38', ink: '#c9ced6' },
      learning: { fill: '#33284a', ink: '#e3c8fd' },
    },
    paths: ['#8ab4ff', '#ffb26b', '#81c995', '#d7aefb', '#4dd0c4', '#f48fb1', '#c8b3a6', '#b0bec5'],
    asnRoles: { excluded_source: '#c8b3a6', probe_network: '#b0bec5' },
    loss: '#ff8a80',
    rtt: '#e7e9ed',
  },
};

/** Text, glyph and accessible name for each mesh cell state. State is never colour alone. */
export const STATE_META: Record<CellState, { label: string; glyph: string; description: string; term?: GlossaryTerm }> = {
  unchanged: { label: 'Unchanged', glyph: '=', description: 'On a baseline path, no loss or latency event.' },
  on_region_asn: {
    label: 'On new ASN',
    glyph: '\u2192',
    description: 'The latest AS path shift moved it to a path that crosses the region ASN: traffic has moved to the new ASN.',
    term: 'onNewAsn',
  },
  shifted_elsewhere: {
    label: 'Shifted elsewhere',
    glyph: '\u21c4',
    description: 'The latest AS path shift moved it to a path whose networks are known and do not include the region ASN.',
    term: 'shiftedElsewhere',
  },
  shifted_pending: {
    label: 'Shifted, networks pending',
    glyph: '\u21e2',
    description: 'The latest AS path shift moved it to a new path, but the networks on that path are not known yet, so whether it crosses the region ASN is not known.',
    term: 'shiftedPending',
  },
  degraded: { label: 'Degraded', glyph: '!', description: 'Loss or latency above baseline for the latest sample.' },
  unreachable: { label: 'Unreachable', glyph: '\u2715', description: 'The latest sample did not reach the target.' },
  no_data: { label: 'No data', glyph: '\u2013', description: 'No usable sample near this instant. Not the same as no change.' },
  learning: { label: 'Learning', glyph: '\u2026', description: 'Target is new; its baseline is still being learned.' },
};

export const CELL_STATES = Object.keys(STATE_META) as CellState[];

/** Text for each campaign role of an ASN; roles are always named next to their colour. */
export const ASN_ROLE_META: Record<AsnRole, { label: string; description: string }> = {
  region: { label: 'region ASN', description: 'The new origin ASN of a campaign region.' },
  excluded_source: { label: 'excluded network', description: 'A network the campaign does not probe from (the legacy origin networks).' },
  probe_network: { label: 'probe network', description: 'The network of one of the campaign’s source probes.' },
  other: { label: 'transit or peer', description: 'Any other network on the path.' },
};
