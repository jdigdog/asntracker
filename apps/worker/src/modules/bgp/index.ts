import { isDue, type ModuleContext, type WorkerModule } from '@routemon/contracts';
import { minuteFloor } from './ids';
import { createStreamListener } from './listener';
import { pollTick } from './poller';

/**
 * The bgp module: records what route collectors see for the campaign prefixes. It stores facts
 * (bgp_state rows from polling, bgp_updates rows from the stream, coverage gaps) and emits
 * bgp.ingested; raising events is the detector's job. Registered in src/index.ts. Imports only
 * @routemon/contracts and files in this folder.
 *
 *   cron (every minute)  poll due prefixes; refresh the watch list when stale; once an hour,
 *                        arm the stream listener of each campaign (see armListeners)
 *   listener             streamListener Durable Object behaviour: one stream socket per
 *                        campaign, open only around windows
 */

/** Re-arms each campaign's listener hourly; it then schedules itself from the region windows. */
export const ARM_PERIOD_MINUTES = 60;

export async function armListeners(ctx: ModuleContext, at: Date): Promise<number> {
  const client = ctx.durables?.streamListener;
  if (!client || !isDue(minuteFloor(at), ARM_PERIOD_MINUTES)) return 0;
  let armed = 0;
  for (const c of await ctx.repos.campaigns.list()) {
    try {
      const res = await client.fetch(
        c.id,
        new Request('https://stream-listener/arm', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ campaignId: c.id }) }),
      );
      if (res.ok) armed += 1;
      else ctx.log.warn('bgp: arming the stream listener failed', { campaignId: c.id, status: res.status });
    } catch (e) {
      ctx.log.warn('bgp: arming the stream listener failed', { campaignId: c.id, error: String(e) });
    }
  }
  return armed;
}

/** The streamListener Durable Object behaviour, claimed through `durable` below. */
export const listener = createStreamListener();

export const module: WorkerModule = {
  name: 'bgp',
  durable: { streamListener: listener },
  async onCron(ctx, at) {
    const [polled, armed] = await Promise.allSettled([pollTick(ctx, at), armListeners(ctx, at)]);
    if (polled.status === 'rejected') ctx.log.error('bgp: poll tick failed', { error: String(polled.reason) });
    if (armed.status === 'rejected') ctx.log.error('bgp: arming listeners failed', { error: String(armed.reason) });
  },
};
