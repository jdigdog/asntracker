import {
  makeMessage,
  type CollectRequested,
  type Json,
  type ModuleContext,
  type ProbeLimits,
  type Settings,
  type Target,
} from '@routemon/contracts';
import { planTick, type BudgetDecision, type DueTarget } from './cadence';
import { sweepDueFetches } from './collect';
import { createMessageId, minuteIso } from './ids';

/**
 * Cron handler, once a minute. Enqueues collect.requested (stage create) for every target due
 * this tick under the budget guard, then enqueues stage fetch for measurements whose result is
 * due. It never calls the provider for measurements itself.
 */

/** Settings row the budget guard writes when it lowers cadence. Null when no warning is active. */
export const BUDGET_WARNING_KEY = 'collect.budget.warning';
const WRITER = 'collector';

export async function onCron(ctx: ModuleContext, at: Date): Promise<void> {
  const provider = ctx.providers.probe;
  if (!provider) {
    ctx.log.debug('collector: no probe provider configured; nothing scheduled');
    return;
  }
  const tick = new Date(minuteIso(at));
  // Scheduling and the fetch sweep are independent: a failure or a slow provider in one never
  // stops the other, and one campaign failing does not stop the next.
  const scheduling = async () => {
    const settings = await ctx.settings.all();
    const campaigns = await ctx.repos.campaigns.list();
    const results = await Promise.allSettled(campaigns.map((c) => scheduleCampaign(ctx, c.id, tick, settings)));
    results.forEach((r, i) => {
      if (r.status === 'rejected') ctx.log.error('collector: scheduling failed', { campaignId: campaigns[i]!.id, error: String(r.reason) });
    });
  };
  const [scheduled, swept] = await Promise.allSettled([scheduling(), sweepDueFetches(ctx, tick)]);
  if (scheduled.status === 'rejected') ctx.log.error('collector: scheduling failed', { error: String(scheduled.reason) });
  if (swept.status === 'rejected') ctx.log.error('collector: fetch sweep failed', { error: String(swept.reason) });
}

async function collectableTargets(ctx: ModuleContext, campaignId: string): Promise<Target[]> {
  const out: Target[] = [];
  let cursor: string | undefined;
  do {
    const page = await ctx.repos.targets.list({ campaignId, enabled: true }, { cursor, limit: 500 });
    out.push(...page.items.filter((t) => t.state !== 'retired'));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

export async function scheduleCampaign(ctx: ModuleContext, campaignId: string, tick: Date, settings: Settings): Promise<CollectRequested[]> {
  const [regions, targets, sources] = await Promise.all([
    ctx.repos.regions.listByCampaign(campaignId),
    collectableTargets(ctx, campaignId),
    ctx.repos.sources.list(campaignId),
  ]);
  const slots = sources.filter((s) => s.fallbackFor === null && s.enabled).length;
  if (targets.length === 0 || slots === 0) return [];

  // The provider's limits are read only on ticks where something could be due: a round is due
  // under the configured cap, or a region is in an elevated mode (its granted period may differ).
  const preview = planTick({ at: tick, regions, targets, sources: slots, settings, limits: null });
  let limits: ProbeLimits | null = null;
  let limitsUnknown = false;
  if (preview.due.length > 0 || [...preview.modes.values()].some((m) => m !== 'baseline')) {
    try {
      limits = await ctx.providers.probe!.getLimits();
    } catch (e) {
      // Without the provider's limits no speed-up is granted: baseline cadence only.
      limitsUnknown = true;
      ctx.log.warn('collector: provider limits unavailable; window and settle run at baseline cadence this tick', { error: String(e) });
    }
  }
  const plan =
    limits || limitsUnknown
      ? planTick({ at: tick, regions, targets, sources: slots, settings, limits, allowElevated: !limitsUnknown })
      : preview;

  await recordBudgetWarning(ctx, tick, plan.decision, plan.droppedForRemaining, limits, limitsUnknown);

  const tickIso = tick.toISOString();
  const messages = plan.due.map((d: DueTarget<Target>) =>
    makeMessage('collect.requested', {
      id: createMessageId(tickIso, d.target.id),
      emittedAt: tickIso,
      campaignId,
      stage: 'create',
      mode: d.mode,
      reason: 'scheduled',
      targetIds: [d.target.id],
    }),
  );
  if (messages.length > 0) {
    await ctx.bus.sendBatch(messages);
    ctx.log.info('collector: rounds enqueued', {
      campaignId,
      tick: tickIso,
      targets: messages.length,
      byMode: countBy(plan.due.map((d) => d.mode)),
    });
  }
  return messages;
}

const countBy = (xs: string[]) => xs.reduce<Record<string, number>>((acc, x) => ({ ...acc, [x]: (acc[x] ?? 0) + 1 }), {});

/**
 * Writes the budget warning to settings when the guard lowered any cadence, and clears it when
 * it no longer does. Writes only when the set of degraded regions or the reason changes.
 */
async function recordBudgetWarning(
  ctx: ModuleContext,
  tick: Date,
  decision: BudgetDecision,
  dropped: readonly DueTarget<Target>[],
  limits: ProbeLimits | null,
  limitsUnknown: boolean,
): Promise<void> {
  const reasons: string[] = [];
  if (limitsUnknown && decision.degraded.length > 0) reasons.push('limits_unknown');
  else if (decision.degraded.length > 0) reasons.push('hourly_cap');
  if (dropped.length > 0) reasons.push('provider_remaining');
  if (decision.baselineOverCap) reasons.push('baseline_over_cap');
  const signature = JSON.stringify({ reasons, degraded: decision.degraded.map((g) => [g.regionId, g.grantedMinutes]) });

  const current = await ctx.repos.settings.get(BUDGET_WARNING_KEY);
  const currentSignature = (current?.value as { signature?: string } | null | undefined)?.signature ?? null;

  if (reasons.length === 0) {
    if (current && current.value !== null) {
      await ctx.repos.settings.set(BUDGET_WARNING_KEY, null, WRITER, tick.toISOString());
      ctx.log.info('collector: budget warning cleared');
    }
    return;
  }
  if (currentSignature === signature) return;

  const value: Json = {
    signature,
    at: tick.toISOString(),
    reasons,
    message:
      'Probe budget reached: cadence lowered towards baseline for the listed regions. ' +
      `Wanted ${Math.round(decision.wantedPerHour)} tests/hour, allowed ${decision.effectiveCap}.`,
    configuredCapPerHour: decision.configuredCap,
    providerLimitPerHour: decision.providerLimitPerHour,
    providerRemaining: limits?.remaining ?? null,
    providerResetAt: limits?.resetAt ?? null,
    providerCreditsRemaining: limits?.creditsRemaining ?? null,
    wantedPerHour: Math.round(decision.wantedPerHour),
    plannedPerHour: Math.round(decision.demandPerHour),
    regions: decision.degraded.map((g) => ({ regionId: g.regionId, mode: g.mode, wantedMinutes: g.wantedMinutes, grantedMinutes: g.grantedMinutes })),
    droppedThisTick: dropped.map((d) => d.target.id),
  };
  await ctx.repos.settings.set(BUDGET_WARNING_KEY, value, WRITER, tick.toISOString());
  ctx.log.warn('collector: probe budget reached; cadence lowered', { reasons, regions: decision.degraded.length, dropped: dropped.length });
}
