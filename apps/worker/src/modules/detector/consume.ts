import type { BgpIngested, Detector, ModuleContext, Path, SampleIngested, Settings } from '@routemon/contracts';
import { inBaseline } from './baseline';
import { enrichSamplePath, type HopEnricher } from './enrichment';
import { pathShiftEventId } from './ids';
import { recordEvents } from './incidents';
import { regionsOf, targetOf } from './memo';
import { activeRules, evaluate } from './rules/registry';
import type { SampleRuleInput } from './rules/types';
import { ms } from './time';

/**
 * Queue consumers. Per message the work is a fixed number of indexed reads, the rules (pure),
 * and at most one write per event plus the incident writes; see the query budgets in
 * consume.test.ts and scenario.test.ts.
 */

const has = (rules: readonly Detector[], type: Detector['type']) => rules.some((r) => r.type === type);

/** True when an onset event for this hash was raised for an earlier sample. */
async function raisedBefore(ctx: ModuleContext, id: string, measuredAt: string): Promise<boolean> {
  const e = await ctx.repos.events.get(id);
  return e !== null && ms(e.occurredAt) < ms(measuredAt);
}

export async function handleSampleIngested(message: SampleIngested, ctx: ModuleContext, enricher: HopEnricher | null): Promise<void> {
  const sample = await ctx.repos.samples.get(message.sampleId);
  if (!sample) {
    ctx.log.warn('detector: sample not found', { id: message.id, sampleId: message.sampleId });
    return;
  }
  const target = await targetOf(ctx, sample.targetId);
  if (!target) {
    ctx.log.warn('detector: target not found', { id: message.id, targetId: sample.targetId });
    return;
  }
  // Learning and retired targets raise nothing; probe failures are never loss.
  const evaluable = target.state === 'active' && sample.status === 'ok';
  if (!evaluable && (!enricher || sample.pathId === null)) return;

  const previous = evaluable ? await ctx.repos.samples.previousForPair(sample.sourceId, sample.targetId, sample.measuredAt) : null;
  const pathIds = [sample.pathId, previous?.pathId ?? null].filter((x): x is number => x !== null);
  const paths = pathIds.length > 0 ? await ctx.repos.paths.getMany(pathIds) : [];
  let path: Path | null = paths.find((p) => p.id === sample.pathId) ?? null;
  const previousPath = previous?.pathId ? (paths.find((p) => p.id === previous.pathId) ?? null) : null;

  // Enrichment runs for every stored path, learning targets included, so baselines see
  // enriched paths from the start.
  if (path && enricher) {
    const res = await enrichSamplePath(ctx.repos, enricher, sample, path, ctx.clock.now().toISOString());
    path = res.path;
    if (res.repointed) sample.pathId = path.id;
  }

  if (!evaluable) return;

  const settings = await ctx.settings.all();
  const rules = activeRules(settings).filter((r) => r.accepts.includes('sample'));
  if (rules.length === 0) return;

  const baseline = await ctx.repos.baselines.get(sample.sourceId, sample.targetId, target.baselineEpoch);

  const seenAsHashes: string[] = [];
  if (has(rules, 'AS_PATH_SHIFT') && baseline && path?.asHash && sample.reached === true && !inBaseline(baseline, path.asHash)) {
    const id = pathShiftEventId('AS_PATH_SHIFT', sample.sourceId, sample.targetId, target.baselineEpoch, path.asHash);
    if (await raisedBefore(ctx, id, sample.measuredAt)) seenAsHashes.push(path.asHash);
  }
  const seenIpHashes: string[] = [];
  if (
    has(rules, 'IP_PATH_SHIFT') &&
    baseline &&
    path &&
    previousPath &&
    sample.reached === true &&
    path.asHash !== null &&
    path.asHash === previousPath.asHash &&
    inBaseline(baseline, path.asHash) &&
    path.ipHash !== previousPath.ipHash
  ) {
    const id = pathShiftEventId('IP_PATH_SHIFT', sample.sourceId, sample.targetId, target.baselineEpoch, path.ipHash);
    if (await raisedBefore(ctx, id, sample.measuredAt)) seenIpHashes.push(path.ipHash);
  }

  const input: SampleRuleInput = { kind: 'sample', sample, path, baseline, target, previousPath, previousSample: previous, seenAsHashes, seenIpHashes };
  const drafts = evaluate(input, settings, rules);
  if (drafts.length === 0) return;
  await recordEvents(ctx, drafts, message.campaignId, { epoch: target.baselineEpoch, sampleId: sample.id, bgpStateId: null }, settings);
}

export async function handleBgpIngested(message: BgpIngested, ctx: ModuleContext): Promise<void> {
  // Streamed updates are stored by the BGP module for the timeline; the rules read polled
  // states, which carry origins and visibility.
  if (message.kind !== 'state' || message.bgpStateId === undefined) return;
  const state = await ctx.repos.bgpStates.get(message.bgpStateId);
  if (!state) {
    ctx.log.warn('detector: bgp state not found', { id: message.id, bgpStateId: message.bgpStateId });
    return;
  }
  const settings: Settings = await ctx.settings.all();
  const rules = activeRules(settings).filter((r) => r.accepts.includes('bgp'));
  if (rules.length === 0) return;
  const previous = await ctx.repos.bgpStates.latest(state.prefix, new Date(ms(state.polledAt)).toISOString());
  const campaignAsns = [...new Set((await regionsOf(ctx, message.campaignId)).map((r) => r.asn))];
  const drafts = evaluate({ kind: 'bgp', state, previous, campaignAsns }, settings, rules);
  if (drafts.length === 0) return;
  await recordEvents(ctx, drafts, message.campaignId, { epoch: null, sampleId: null, bgpStateId: state.id }, settings);
}
