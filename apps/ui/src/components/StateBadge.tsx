import { STATE_META, type CellState } from '../theme/tokens';

/** A mesh state as glyph plus text, coloured as a secondary cue. */
export function StateBadge({ state, compact = false }: { state: CellState; compact?: boolean }) {
  const m = STATE_META[state];
  return (
    <span class={`state-badge state-${state}`} title={m.description}>
      <span aria-hidden="true" class="state-glyph">
        {m.glyph}
      </span>
      {compact ? <span class="visually-hidden">{m.label}</span> : <span>{m.label}</span>}
    </span>
  );
}
