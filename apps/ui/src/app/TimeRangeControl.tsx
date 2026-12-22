import { useEffect, useState } from 'preact/hooks';
import { chooseResolution } from '../lib/resolution';
import { DAY, fmtTime, fromInputValue, HOUR, ms, toInputValue, toIso } from '../lib/time';
import { useApp } from './context';
import { regionLabel } from '../lib/regions';

const PRESETS: { label: string; ms: number }[] = [
  { label: '6 h', ms: 6 * HOUR },
  { label: '24 h', ms: 24 * HOUR },
  { label: '7 d', ms: 7 * DAY },
];

/** Time range for every view: presets relative to server time, a region window, or custom UTC. */
export function TimeRangeControl() {
  const { range, setRange, now, regions } = useApp();
  const [from, setFrom] = useState(toInputValue(range.from));
  const [to, setTo] = useState(toInputValue(range.to));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setFrom(toInputValue(range.from));
    setTo(toInputValue(range.to));
  }, [range.from, range.to]);

  const apply = (e: Event) => {
    e.preventDefault();
    const f = fromInputValue(from);
    const t = fromInputValue(to);
    if (!f || !t) return setError('Enter both times as YYYY-MM-DD HH:MM (UTC).');
    if (ms(f) >= ms(t)) return setError('The start must be before the end.');
    // The range cap (api.max_range_hours) is a setting viewers cannot read; the API refuses an
    // over-cap range with range_too_large and each view shows that error with its fix.
    setError(null);
    setRange({ from: f, to: t });
  };

  const span = Date.parse(range.to) - Date.parse(range.from);
  return (
    <section class="time-range" aria-label="Time range">
      <div class="preset-group" role="group" aria-label="Last">
        <span class="muted">Last</span>
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            class="button button-quiet"
            aria-pressed={ms(range.to) === ms(now) && span === p.ms}
            onClick={() => setRange({ from: toIso(Date.parse(now) - p.ms), to: now })}
          >
            {p.label}
          </button>
        ))}
      </div>
      {regions.length > 0 && (
        <label class="field-inline">
          <span>Window</span>
          <select
            value=""
            onChange={(e) => {
              const r = regions.find((x) => x.id === (e.target as HTMLSelectElement).value);
              if (r) setRange({ from: toIso(Date.parse(r.windowStart) - HOUR), to: toIso(Date.parse(r.windowEnd) + HOUR) });
            }}
          >
            <option value="">Jump to a window…</option>
            {regions.map((r) => (
              <option key={r.id} value={r.id}>
                {regionLabel(r)}, {fmtTime(r.windowStart)}
              </option>
            ))}
          </select>
        </label>
      )}
      <form class="custom-range" onSubmit={apply}>
        <label class="field-inline">
          <span>From (UTC)</span>
          <input type="datetime-local" value={from} onInput={(e) => setFrom((e.target as HTMLInputElement).value)} />
        </label>
        <label class="field-inline">
          <span>To (UTC)</span>
          <input type="datetime-local" value={to} onInput={(e) => setTo((e.target as HTMLInputElement).value)} />
        </label>
        <button type="submit" class="button">
          Apply
        </button>
      </form>
      <span class="muted range-summary">
        {fmtTime(range.from)} to {fmtTime(range.to)} · resolution {chooseResolution(range.from, range.to)}
      </span>
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
