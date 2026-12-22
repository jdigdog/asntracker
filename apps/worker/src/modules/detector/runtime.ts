import type { ModuleContext } from '@routemon/contracts';
import { createHopEnricher, type HopEnricher } from './enrichment';
import { lookupBudget } from './budgets';
import { batchSlot, latestStateOf, mayLog, perBatch, watchedOf } from './memo';
import { watchedOriginLookup } from './origins';

/** Log lines per batch for addresses in a campaign range answered by the fallback lookup. */
const RANGE_FALLBACK_LOG_LINES = 5;

const MINUTE_MS = 60_000;

/** Per-batch enrichers, keyed by campaign. */
const ENRICHERS = batchSlot<HopEnricher>('enricher');

/**
 * Hop enrichment for one batch and campaign, or null when the runtime has no origin lookup
 * (no provider token configured): enrichment then stays off and the probe ASNs are kept.
 *
 * Per batch (per ModuleContext): one enricher per campaign, whose caches drop with the batch;
 * the campaign's watched list read once; bgp_states reads memoised by prefix and time.
 *
 * Per isolate (budgets.ts): two lookup budgets per 5-minute window, clock-aligned,
 * enrich.lookup.origins_per_5min for origin lookups and enrich.lookup.names_per_5min for name
 * lookups. Names have their own budget so annotations for one sample never spend the origin
 * lookups the next sample needs to be enriched at all. Thresholds come from settings.
 */
export function runtimeEnricher(ctx: ModuleContext, campaignId: string): Promise<HopEnricher | null> {
  const origins = ctx.providers.origins;
  if (!origins) return Promise.resolve(null);
  return perBatch(ctx, ENRICHERS, campaignId, async () => {
    const settings = await ctx.settings.all();
    const budgets = {
      origins: lookupBudget('origins', ctx.clock, settings['enrich.lookup.origins_per_5min']),
      names: lookupBudget('names', ctx.clock, settings['enrich.lookup.names_per_5min']),
    };
    const lookup = watchedOriginLookup({ watched: () => watchedOf(ctx, campaignId), latest: (prefix, at) => latestStateOf(ctx, prefix, at) }, origins, {
      ownStateMaxAgeMs: settings['enrich.own_state_max_age_minutes'] * MINUTE_MS,
      campaignRangeMaxAgeMs: settings['enrich.campaign_range_max_age_minutes'] * MINUTE_MS,
      onRangeFallback: (address, detail) => {
        if (mayLog(ctx, 'enrich.range_fallback', RANGE_FALLBACK_LOG_LINES)) ctx.log.info('detector: campaign-range address enriched from the routing-table lookup', { address, campaignId, ...detail });
      },
    });
    return createHopEnricher(lookup, ctx.providers.asnNames, { budgets });
  });
}
