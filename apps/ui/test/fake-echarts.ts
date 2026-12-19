import type { ChartInstance } from '../src/charts/echarts';

/** Stand-in for the ECharts module in tests: records options and lets tests fire events. */
export interface FakeChart extends ChartInstance {
  el: HTMLElement;
  option: Record<string, unknown>;
  handlers: Map<string, ((p: unknown) => void)[]>;
  fire(event: string, params: unknown): void;
}

export const charts: FakeChart[] = [];

export function initChart(el: HTMLElement): ChartInstance {
  const chart: FakeChart = {
    el,
    option: {},
    handlers: new Map(),
    setOption(option) {
      chart.option = option as Record<string, unknown>;
    },
    on(event, handler) {
      chart.handlers.set(event, [...(chart.handlers.get(event) ?? []), handler]);
    },
    fire(event, params) {
      for (const h of chart.handlers.get(event) ?? []) h(params);
    },
    resize() {},
    dispose() {
      const i = charts.indexOf(chart);
      if (i >= 0) charts.splice(i, 1);
    },
    getOption() {
      return chart.option;
    },
  };
  charts.push(chart);
  return chart;
}
