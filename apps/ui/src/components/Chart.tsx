import { useEffect, useRef } from 'preact/hooks';
import type { ChartInstance } from '../charts/echarts';

export interface ChartProps {
  option: object;
  height: number;
  /** Accessible name; the chart is an image with a text alternative nearby. */
  label: string;
  onClick?: (params: Record<string, unknown>) => void;
  /** Called with the visible x range (ms) after a zoom gesture settles. */
  onZoom?: (range: { start: number; end: number }) => void;
}

/** An ECharts chart. The library is loaded on first use, in its own chunk. */
export function Chart({ option, height, label, onClick, onZoom }: ChartProps) {
  const el = useRef<HTMLDivElement>(null);
  const inst = useRef<ChartInstance | null>(null);
  const latest = useRef(option);
  const handlers = useRef({ onClick, onZoom });
  latest.current = option;
  handlers.current = { onClick, onZoom };

  useEffect(() => {
    let disposed = false;
    let ro: ResizeObserver | undefined;
    let zoomTimer: ReturnType<typeof setTimeout> | undefined;
    void import('../charts/echarts').then(({ initChart }) => {
      if (disposed || !el.current) return;
      const chart = initChart(el.current);
      inst.current = chart;
      chart.setOption(latest.current, { notMerge: true });
      chart.on('click', (p) => handlers.current.onClick?.(p as Record<string, unknown>));
      chart.on('datazoom', () => {
        clearTimeout(zoomTimer);
        zoomTimer = setTimeout(() => {
          const opt = chart.getOption() as { dataZoom?: { startValue?: number; endValue?: number }[] };
          const z = opt.dataZoom?.[0];
          if (z && typeof z.startValue === 'number' && typeof z.endValue === 'number') handlers.current.onZoom?.({ start: z.startValue, end: z.endValue });
        }, 400);
      });
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => chart.resize());
        ro.observe(el.current);
      }
    });
    return () => {
      disposed = true;
      clearTimeout(zoomTimer);
      ro?.disconnect();
      inst.current?.dispose();
      inst.current = null;
    };
  }, []);

  useEffect(() => {
    inst.current?.setOption(option, { notMerge: true });
  }, [option]);

  return <div ref={el} class="chart" role="img" aria-label={label} style={{ height: `${height}px` }} />;
}
