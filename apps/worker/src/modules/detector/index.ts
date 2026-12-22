import type { ModuleContext, WorkerModule } from '@routemon/contracts';
import { BaselineJobs } from './baseline-jobs';
import { handleBgpIngested, handleSampleIngested } from './consume';
import type { HopEnricher } from './enrichment';
import { closeQuietIncidents } from './incidents';
import { runtimeEnricher } from './runtime';

/**
 * The detector module: hop enrichment, path hashing, baselines, the plug-in rules and incident
 * grouping. Deterministic; no AI. Registered in src/index.ts. Imports only @routemon/contracts
 * and files in this folder.
 */

export interface DetectorDeps {
  /**
   * Hop enrichment for a batch and campaign, or null to keep the ASNs the probe reported.
   * Called lazily, only for a sample with a stored path. The registered module uses
   * runtimeEnricher, which is null when the runtime has no origin lookup.
   */
  enricher?: (ctx: ModuleContext, campaignId: string) => HopEnricher | null | Promise<HopEnricher | null>;
}

export async function onCron(ctx: ModuleContext, at: Date): Promise<void> {
  const settings = await ctx.settings.all();
  try {
    const report = await new BaselineJobs(ctx, settings).run(at);
    if (report.promoted.length + report.recomputed.length + report.frozen.length > 0) ctx.log.info('detector: baselines', { ...report });
  } catch (e) {
    ctx.log.error('detector: baseline jobs failed', { error: String(e) });
  }
  const closed = await closeQuietIncidents(ctx, at, settings);
  if (closed.length > 0) ctx.log.info('detector: incidents closed', { closed });
}

export function createDetectorModule(deps: DetectorDeps = {}): WorkerModule {
  return {
    name: 'detector',
    onCron,
    handlers: {
      'sample.ingested': (message, ctx) =>
        handleSampleIngested(message, ctx, async () => (deps.enricher ? await deps.enricher(ctx, message.campaignId) : null)),
      'bgp.ingested': (message, ctx) => handleBgpIngested(message, ctx),
    },
  };
}

export { runtimeEnricher };

export const module: WorkerModule = createDetectorModule({ enricher: runtimeEnricher });
