import { render, waitFor } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { Chart } from '../src/components/Chart';
import { charts } from './fake-echarts';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

/** Wheel events that reach the chart's own handlers (ECharts listens on its element). */
async function wheelsReachingChart(pageWheel: boolean, ctrlKey: boolean): Promise<number> {
  const { container, unmount } = render(<Chart option={{}} height={100} label="chart" pageWheel={pageWheel} />);
  await waitFor(() => expect(charts.length).toBe(1));
  const el = container.querySelector('.chart')!;
  const canvas = el.appendChild(document.createElement('canvas'));
  let reached = 0;
  el.addEventListener('wheel', () => reached++);
  const wheel = new WheelEvent('wheel', { deltaY: 40, bubbles: true, cancelable: true });
  // happy-dom drops modifier keys from the WheelEvent init.
  Object.defineProperty(wheel, 'ctrlKey', { value: ctrlKey });
  canvas.dispatchEvent(wheel);
  unmount();
  return reached;
}

describe('Chart mouse wheel', () => {
  it('keeps a plain wheel from the chart when the page should scroll', async () => {
    expect(await wheelsReachingChart(true, false)).toBe(0);
  });
  it('still gives Ctrl+wheel (and trackpad pinch) to the chart for zooming', async () => {
    expect(await wheelsReachingChart(true, true)).toBe(1);
  });
  it('leaves other charts alone', async () => {
    expect(await wheelsReachingChart(false, false)).toBe(1);
  });
});
