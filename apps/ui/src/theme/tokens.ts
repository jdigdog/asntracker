import type { api } from '@routemon/contracts';

/**
 * Colour tokens for both themes. CSS custom properties and chart options both read from here,
 * and a test checks every text and state pair against WCAG AA contrast.
 */

export type ThemeName = 'light' | 'dark';
export type CellState = api.MeshCellState;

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
  states: Record<CellState, StateColours>;
  /** Distinct-path palette; every entry has 3:1 contrast with the surface. */
  paths: string[];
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
      unchanged: { fill: '#2e7d32', ink: '#ffffff' },
      path_shifted: { fill: '#1557b0', ink: '#ffffff' },
      degraded: { fill: '#f6b73c', ink: '#1b1f24' },
      unreachable: { fill: '#b3261e', ink: '#ffffff' },
      no_data: { fill: '#dfe3e8', ink: '#2f3742' },
      learning: { fill: '#6a1b9a', ink: '#ffffff' },
    },
    paths: ['#1557b0', '#c2410c', '#2e7d32', '#7b1fa2', '#00796b', '#ad1457', '#6d4c41', '#455a64'],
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
      unchanged: { fill: '#81c995', ink: '#0f1115' },
      path_shifted: { fill: '#8ab4ff', ink: '#0f1115' },
      degraded: { fill: '#fdd663', ink: '#0f1115' },
      unreachable: { fill: '#ff8a80', ink: '#0f1115' },
      no_data: { fill: '#3a404b', ink: '#e7e9ed' },
      learning: { fill: '#d7aefb', ink: '#0f1115' },
    },
    paths: ['#8ab4ff', '#ffb26b', '#81c995', '#d7aefb', '#4dd0c4', '#f48fb1', '#c8b3a6', '#b0bec5'],
    loss: '#ff8a80',
    rtt: '#e7e9ed',
  },
};

/** Text, glyph and accessible name for each mesh cell state. State is never colour alone. */
export const STATE_META: Record<CellState, { label: string; glyph: string; description: string }> = {
  unchanged: { label: 'Unchanged', glyph: '=', description: 'On a baseline path, no loss or latency event.' },
  path_shifted: { label: 'Path shifted', glyph: '\u21c4', description: 'On the path the latest AS path shift moved it to.' },
  degraded: { label: 'Degraded', glyph: '!', description: 'Loss or latency above baseline for the latest sample.' },
  unreachable: { label: 'Unreachable', glyph: '\u2715', description: 'The latest sample did not reach the target.' },
  no_data: { label: 'No data', glyph: '\u2013', description: 'No usable sample near this instant. Not the same as no change.' },
  learning: { label: 'Learning', glyph: '\u2026', description: 'Target is new; its baseline is still being learned.' },
};

export const CELL_STATES = Object.keys(STATE_META) as CellState[];
