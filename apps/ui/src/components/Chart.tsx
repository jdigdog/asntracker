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
  /**
   * Leave a plain mouse wheel to the page: only Ctrl+wheel (also what a trackpad pinch sends)
   * reaches the chart. ECharts stops every wheel event over a grid that has an inside zoom,
   * even when that zoom only acts with Ctrl held, so a chart taller than the screen would
   * otherwise trap page scrolling.
   */
  pageWheel?: boolean;
}

/** An ECharts chart. The library is loaded on first use, in its own chunk. */
export function Chart({ option, height, label, onClick, onZoom, pageWheel = false }: ChartProps) {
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

  useEffect(() => {
    const node = el.current;
    if (!pageWheel || !node) return;
    // Capture on the chart's own element runs before the chart's handlers on its canvas; stopping
    // propagation (not the default) keeps the event from them and lets the page scroll.
    const toPage = (e: Event) => {
      if (!(e as WheelEvent).ctrlKey) e.stopPropagation();
    };
    for (const type of ['wheel', 'mousewheel', 'DOMMouseScroll']) node.addEventListener(type, toPage, { capture: true, passive: true });
    return () => {
      for (const type of ['wheel', 'mousewheel', 'DOMMouseScroll']) node.removeEventListener(type, toPage, { capture: true });
    };
  }, [pageWheel]);

  return <div ref={el} class="chart" role="img" aria-label={label} style={{ height: `${height}px` }} />;
}
