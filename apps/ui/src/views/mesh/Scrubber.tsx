import type { Region } from '@routemon/contracts';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { useApp } from '../../app/context';
import { Chart } from '../../components/Chart';
import { fmtTime, HOUR, MINUTE, ms, toIso } from '../../lib/time';
import type { Theme } from '../../theme/tokens';
import { regionLabel } from '../../lib/regions';

/** Does a region's window overlap the range? Compares parsed times. */
const overlaps = (r: Region, from: string, to: string) => ms(r.windowEnd) >= ms(from) && ms(r.windowStart) <= ms(to);

/** Scrubber chart: the selected range with each region's window shaded and the instant marked. */
export function scrubberOption(t: Theme, from: string, to: string, at: string, regions: Region[]) {
  const windows = regions
    .filter((r) => overlaps(r, from, to))
    .map((r) => [
      { name: regionLabel(r), xAxis: r.windowStart, itemStyle: { color: t.window, borderColor: t.accent, borderWidth: 1, borderType: 'dashed' } },
      { xAxis: r.windowEnd },
    ]);
  return {
    animation: false,
    aria: { enabled: true, label: { description: `Time range ${fmtTime(from)} to ${fmtTime(to)}. ${windows.length} region windows shaded. Selected instant ${fmtTime(at)}.` } },
    grid: { left: 16, right: 16, top: 18, bottom: 22 },
    xAxis: { type: 'time', min: from, max: to, axisLabel: { color: t.textMuted }, axisLine: { lineStyle: { color: t.border } } },
    yAxis: { type: 'value', show: false, min: 0, max: 1 },
    series: [
      {
        type: 'line',
        name: 'windows',
        data: [],
        silent: false,
        markArea: { label: { show: true, position: 'insideTop', color: t.text, fontSize: 11 }, data: windows },
        markLine: {
          symbol: 'none',
          label: { formatter: 'selected', color: t.text },
          lineStyle: { color: t.text, width: 2, type: 'solid' },
          data: [{ xAxis: at }],
        },
      },
    ],
  };
}

interface Props {
  at: string;
  onChange: (iso: string) => void;
  regions: Region[];
}

export function Scrubber({ at, onChange, regions }: Props) {
  const { range, theme, now } = useApp();
  const fromMs = Date.parse(range.from);
  const toMs = Date.parse(range.to);
  const [value, setValue] = useState(Date.parse(at));
  useEffect(() => setValue(Date.parse(at)), [at]);
  // Commit after the slider settles, so dragging does not fire a request per step.
  useEffect(() => {
    if (value === Date.parse(at)) return;
    const h = setTimeout(() => onChange(toIso(value)), 300);
    return () => clearTimeout(h);
  }, [value]);

  const option = useMemo(() => scrubberOption(theme, range.from, range.to, toIso(value), regions), [theme, range.from, range.to, value, regions]);
  const clamp = (ms: number) => Math.min(Math.max(ms, fromMs), Math.min(toMs, Date.parse(now)));
  const step = (ms: number) => onChange(toIso(clamp(Date.parse(at) + ms)));
  const visible = regions.filter((r) => overlaps(r, range.from, range.to));
  const jumpTo = (r: Region) => onChange(ms(r.windowStart) > ms(range.from) ? r.windowStart : range.from);

  return (
    <section class="scrubber" aria-label="Time scrubber">
      <Chart
        option={option}
        height={74}
        label={`Scrubber from ${fmtTime(range.from)} to ${fmtTime(range.to)}; shaded areas are region windows`}
        onClick={(p) => {
          const name = p.name as string | undefined;
          const r = regions.find((x) => x.name === name);
          if (r) jumpTo(r);
        }}
      />
      <div class="scrubber-controls">
        <label class="field-inline scrubber-slider">
          <span>Instant</span>
          <input
            type="range"
            min={fromMs}
            max={toMs}
            step={MINUTE}
            value={value}
            aria-valuetext={fmtTime(toIso(value))}
            onInput={(e) => setValue(Number((e.target as HTMLInputElement).value))}
          />
        </label>
        <output class="scrubber-value">{fmtTime(toIso(value))}</output>
        <div role="group" aria-label="Step" class="button-row">
          <button type="button" class="button button-quiet" onClick={() => step(-HOUR)}>
            −1 h
          </button>
          <button type="button" class="button button-quiet" onClick={() => step(-2 * MINUTE)}>
            −2 min
          </button>
          <button type="button" class="button button-quiet" onClick={() => step(2 * MINUTE)}>
            +2 min
          </button>
          <button type="button" class="button button-quiet" onClick={() => step(HOUR)}>
            +1 h
          </button>
          <button type="button" class="button button-quiet" onClick={() => onChange(clamp(Date.parse(now)) === Date.parse(now) ? now : toIso(clamp(Date.parse(now))))}>
            Latest
          </button>
        </div>
      </div>
      {visible.length > 0 && (
        <ul class="window-list" aria-label="Region windows in this range">
          {visible.map((r) => (
            <li key={r.id}>
              <button type="button" class="link-button" onClick={() => jumpTo(r)}>
                {regionLabel(r)}
              </button>{' '}
              <span class="muted">
                window {fmtTime(r.windowStart)} to {fmtTime(r.windowEnd)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
