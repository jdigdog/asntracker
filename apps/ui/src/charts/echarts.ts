import { BarChart, LineChart, SankeyChart, ScatterChart } from 'echarts/charts';
import {
  AriaComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  TitleComponent,
  TooltipComponent,
} from 'echarts/components';
import * as echarts from 'echarts/core';
import { SVGRenderer } from 'echarts/renderers';

/** ECharts with only the charts and components the views use. Loaded lazily by <Chart>. */
echarts.use([
  BarChart,
  LineChart,
  SankeyChart,
  ScatterChart,
  AriaComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  TitleComponent,
  TooltipComponent,
  SVGRenderer,
]);

export interface ChartInstance {
  setOption(option: object, opts?: { notMerge?: boolean }): void;
  on(event: string, handler: (params: unknown) => void): void;
  resize(): void;
  dispose(): void;
  getOption(): unknown;
}

export function initChart(el: HTMLElement): ChartInstance {
  return echarts.init(el, undefined, { renderer: 'svg' }) as unknown as ChartInstance;
}
