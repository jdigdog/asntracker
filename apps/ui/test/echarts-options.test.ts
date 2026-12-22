// @vitest-environment node
import * as echarts from 'echarts';
import { describe, expect, inject, it } from 'vitest';
import { buildMockData } from '../mock/dataset';
import { createMockServer } from '../mock/server';
import { THEMES } from '../src/theme/tokens';
import { sankeyOption } from '../src/views/drill/DrillView';
import { scrubberOption } from '../src/views/mesh/Scrubber';
import { regionLabel } from '../src/lib/regions';
import { buildModel } from '../src/views/timeline/model';
import { timelineOption, timelineHeight } from '../src/views/timeline/options';
import type { api } from '@routemon/contracts';

/** The real ECharts (server-side SVG render) accepts every option the views build. */
describe('ECharts renders the view options', () => {
  const data = buildMockData(inject('scenarios'));
  const server = createMockServer(data);
  const region = data.regions.find((r) => data.samples.some((s) => s.regionId === r.id))!;
  const render = (option: object, height: number) => {
    const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 1000, height });
    chart.setOption(option as echarts.EChartsCoreOption);
    const svg = chart.renderToSVGString();
    chart.dispose();
    return svg;
  };

  for (const theme of Object.values(THEMES)) {
    it(`timeline (${theme.name})`, async () => {
      const from = new Date(Date.parse(region.windowStart) - 3_600_000).toISOString();
      const to = new Date(Date.parse(region.windowEnd) + 3_600_000).toISOString();
      const res = await server.handle({ method: 'GET', url: `/api/regions/${encodeURIComponent(region.id)}/timeline?from=${from}&to=${to}` });
      const tl = res.body as api.TimelineResponse;
      const model = buildModel(tl, { sources: new Map(data.sources.map((s) => [s.id, s])), targets: new Map(data.targets.map((t) => [t.id, t])) }, {});
      const svg = render(timelineOption(tl, model, theme), timelineHeight(model.lanes.length));
      expect(svg).toContain('<svg');
      expect(svg).toContain('P1');
      expect(svg).toContain('window');
    });

    it(`timeline leaves the plain mouse wheel to the page (${theme.name})`, async () => {
      // The chart is taller than the screen: a wheel zoom would trap page scrolling over it.
      const res = await server.handle({ method: 'GET', url: `/api/regions/${encodeURIComponent(region.id)}/timeline?from=${region.windowStart}&to=${region.windowEnd}` });
      const tl = res.body as api.TimelineResponse;
      const model = buildModel(tl, { sources: new Map(), targets: new Map() }, {});
      const opt = timelineOption(tl, model, theme) as { dataZoom: { type: string; zoomOnMouseWheel?: unknown; moveOnMouseWheel?: unknown }[] };
      const inside = opt.dataZoom.find((z) => z.type === 'inside')!;
      expect(inside.zoomOnMouseWheel).toBe('ctrl');
      expect(inside.moveOnMouseWheel).toBe(false);
    });

    it(`scrubber and sankey (${theme.name})`, async () => {
      expect(render(scrubberOption(theme, new Date(Date.parse(data.now) - 10 * 3_600_000).toISOString(), data.now, data.now, data.regions), 74)).toContain(regionLabel(region));
      const prefix = data.watchedPrefixes[0]!.prefix;
      const res = await server.handle({ method: 'GET', url: `/api/bgp/as-paths?prefix=${encodeURIComponent(prefix)}&from=${region.windowStart}&to=${region.windowEnd}` });
      expect(render(sankeyOption(res.body as api.AsPathsResponse, theme), 300)).toContain(`AS${region.asn}`);
    });
  }
});
