import type { ModuleContext } from '@routemon/contracts';
import { createHopEnricher, type HopEnricher } from './enrichment';
import { latestStateOf, lookupBudgetOf, mayLog, perBatch, watchedOf } from './memo';
import { watchedOriginLookup } from './origins';

/** Log lines per batch for addresses in a campaign range answered by the fallback lookup. */
const RANGE_FALLBACK_LOG_LINES = 5;

const MINUTE_MS = 60_000;

/**
 * Hop enrichment for one batch and campaign, or null when the runtime has no origin lookup
 * (no provider token configured): enrichment then stays off and the probe ASNs are kept.
 *
 * Everything is per batch (per ModuleContext): one enricher per campaign, whose caches drop
 * with the batch; the campaign's watched list read once; bgp_states reads memoised by prefix
 * and time; and one LookupBudget of enrich.lookup.max_per_invocation network lookups shared by
 * every origin and name lookup of the batch. Thresholds come from settings.
 */
export function runtimeEnricher(ctx: ModuleContext, campaignId: string): Promise<HopEnricher | null> {
  const origins = ctx.providers.origins;
  if (!origins) return Promise.resolve(null);
  return perBatch(ctx, `enricher:${campaignId}`, async () => {
    const settings = await ctx.settings.all();
    const budget = lookupBudgetOf(ctx, settings['enrich.lookup.max_per_invocation']);
    const lookup = watchedOriginLookup({ watched: () => watchedOf(ctx, campaignId), latest: (prefix, at) => latestStateOf(ctx, prefix, at) }, origins, {
      ownStateMaxAgeMs: settings['enrich.own_state_max_age_minutes'] * MINUTE_MS,
      campaignRangeMaxAgeMs: settings['enrich.campaign_range_max_age_minutes'] * MINUTE_MS,
      onRangeFallback: (address, detail) => {
        if (mayLog(ctx, 'enrich.range_fallback', RANGE_FALLBACK_LOG_LINES)) ctx.log.info('detector: campaign-range address enriched from the routing-table lookup', { address, campaignId, ...detail });
      },
    });
    return createHopEnricher(lookup, ctx.providers.asnNames, { budget });
  });
}
