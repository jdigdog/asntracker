import { THEMES, type Theme, type ThemeName } from './tokens';

const KEY = 'routemon.theme';

export function preferredTheme(): ThemeName {
  const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
  if (stored === 'light' || stored === 'dark') return stored;
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function storeTheme(name: ThemeName) {
  localStorage.setItem(KEY, name);
}

/** CSS custom properties for a theme. */
export function cssVariables(t: Theme): Record<string, string> {
  const vars: Record<string, string> = {
    '--bg': t.bg,
    '--surface': t.surface,
    '--surface-alt': t.surfaceAlt,
    '--text': t.text,
    '--text-muted': t.textMuted,
    '--border': t.border,
    '--link': t.link,
    '--focus': t.focus,
    '--accent': t.accent,
    '--accent-ink': t.accentInk,
    '--danger': t.danger,
    '--ok': t.ok,
    '--warn': t.warn,
    '--window': t.window,
    '--gap': t.gap,
    '--added-fill': t.added.fill,
    '--added-ink': t.added.ink,
    '--removed-fill': t.removed.fill,
    '--removed-ink': t.removed.ink,
    '--changed-fill': t.changed.fill,
    '--changed-ink': t.changed.ink,
  };
  for (const [state, c] of Object.entries(t.states)) {
    vars[`--state-${state}-fill`] = c.fill;
    vars[`--state-${state}-ink`] = c.ink;
  }
  t.paths.forEach((c, i) => (vars[`--path-${i}`] = c));
  return vars;
}

export function applyTheme(name: ThemeName) {
  const root = document.documentElement;
  root.dataset.theme = name;
  root.style.colorScheme = name;
  for (const [k, v] of Object.entries(cssVariables(THEMES[name]))) root.style.setProperty(k, v);
}
