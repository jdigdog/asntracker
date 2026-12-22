import type { Baseline, BgpIngested, Detector, ModuleContext, Path, SampleIngested, Settings } from '@routemon/contracts';
import { inBaseline } from './baseline';
import { enrichSamplePath, type HopEnricher } from './enrichment';
import { pathShiftEventId } from './ids';
import { recordEvents } from './incidents';
import { mayLog, regionsOf, targetOf } from './memo';
import { activeRules, evaluate } from './rules/registry';
import type { SampleRuleInput } from './rules/types';
import { ms } from './time';

/**
 * Queue consumers. Per message the work is a fixed number of indexed reads, the rules (pure),
 * and at most one write per event plus the incident writes; see the query budgets in
 * consume.test.ts and scenario.test.ts.
 */

/** Rules that compare hop ASNs with the baseline or the previous path. */
const PATH_SHAPE_RULES = new Set<Detector['type']>(['AS_PATH_SHIFT', 'IP_PATH_SHIFT']);

const has = (rules: readonly Detector[], type: Detector['type']) => rules.some((r) => r.type === type);

/** True when an onset event for this hash was raised for an earlier sample. */
async function raisedBefore(ctx: ModuleContext, id: string, measuredAt: string): Promise<boolean> {
  const e = await ctx.repos.events.get(id);
  return e !== null && ms(e.occurredAt) < ms(measuredAt);
}

/** Log lines per batch for samples whose enrichment was skipped. */
const SKIPPED_LOG_LINES = 5;

/**
 * The path AS_PATH_SHIFT judges this sample's route on: the path the baseline's path set can
 * be compared with.
 *
 * A baseline with pathBasis 'enriched' holds enriched as_hashes, so the route is judged on the
 * enriched path the sample points at.
 *
 * A baseline with pathBasis 'probe' holds as_hashes of paths as the probe reported them: it was
 * computed before enrichment was on, or while no sample of the lookback was enriched yet (see
 * computeBaseline), and it may be frozen that way for a whole window. When enrichment re-pointed
 * the sample away from a probe path that enrichment never confirmed (its enriched as_hash
 * differs), the enriched as_hash cannot be in that set even for a normal route, so the route is
 * judged on the probe path instead: like with like. This raises every shift the probe can see
 * (a new probe as_hash) and no false one. A probe path that enrichment did confirm (enrichedAt
 * set: probe and enriched as_hash agreed) has its as_hash in the probe set on the baseline's
 * own terms, so a later difference is a genuine change and the enriched path is judged.
 *
 * Only for 'probe' baselines: against an enriched set a probe as_hash means nothing, and an
 * unconfirmed probe path whose hash happens to be in it (put there by another route) must not
 * hide a new enriched as_hash.
 */
export function asPathShiftPath(baseline: Baseline | null, path: Path | null, probePath: Path | null): Path | null {
  if (baseline?.pathBasis === 'probe' && probePath && probePath.enrichedAt === null) return probePath;
  return path;
}

export async function handleSampleIngested(message: SampleIngested, ctx: ModuleContext, getEnricher: () => Promise<HopEnricher | null>): Promise<void> {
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
  if (!evaluable && sample.pathId === null) return;
  const enricher = sample.pathId === null ? null : await getEnricher();
  if (!evaluable && !enricher) return;

  const previous = evaluable ? await ctx.repos.samples.previousForPair(sample.sourceId, sample.targetId, sample.measuredAt) : null;
  const pathIds = [sample.pathId, previous?.pathId ?? null].filter((x): x is number => x !== null);
  const paths = pathIds.length > 0 ? await ctx.repos.paths.getMany(pathIds) : [];
  let path: Path | null = paths.find((p) => p.id === sample.pathId) ?? null;
  const previousPath = previous?.pathId ? (paths.find((p) => p.id === previous.pathId) ?? null) : null;

  // Enrichment runs for every stored path, learning targets included, so baselines see
  // enriched paths from the start.
  //
  // When an origin lookup fails (rate limit, open breaker, budget spent) the sample keeps its
  // probe path and the path-shape rules skip it: its ASNs come from the probe, the baseline's
  // from the lookup, so comparing them would raise a false shift. The message is not retried:
  // a breaker can stay open for minutes and a retry storm would only push loss, latency and
  // reachability detection late or into the dead-letter queue.
  let enrichmentSkipped = false;
  /** The probe path the sample pointed at before enrichment re-pointed it, if it did. */
  let probePath: Path | null = null;
  if (path && enricher) {
    const res = await enrichSamplePath(ctx.repos, enricher, sample, path, ctx.clock.now().toISOString());
    if (res.repointed) {
      probePath = path;
      sample.pathId = res.path.id;
    }
    path = res.path;
    if (res.skipped) {
      enrichmentSkipped = true;
      if (mayLog(ctx, 'enrich.skipped', SKIPPED_LOG_LINES)) {
        ctx.log.warn('detector: enrichment skipped, path-shape rules not run for this sample', { id: message.id, sampleId: sample.id, error: res.skipped.message, retryAt: res.skipped.retryAt });
      }
    }
  }

  if (!evaluable) return;

  const settings = await ctx.settings.all();
  const rules = activeRules(settings).filter((r) => r.accepts.includes('sample') && !(enrichmentSkipped && PATH_SHAPE_RULES.has(r.type)));
  if (rules.length === 0) return;

  const baseline = await ctx.repos.baselines.get(sample.sourceId, sample.targetId, target.baselineEpoch);

  const shiftPath = has(rules, 'AS_PATH_SHIFT') ? asPathShiftPath(baseline, path, probePath) : path;
  if (shiftPath !== path && mayLog(ctx, 'enrich.probe_baseline', SKIPPED_LOG_LINES)) {
    ctx.log.info('detector: baseline path set is from probe paths, AS_PATH_SHIFT judged on the probe path', { id: message.id, sampleId: sample.id, probeAsHash: shiftPath?.asHash ?? null, asHash: path?.asHash ?? null, frozen: baseline?.frozen ?? null });
  }

  const seenAsHashes: string[] = [];
  if (has(rules, 'AS_PATH_SHIFT') && baseline && shiftPath?.asHash && sample.reached === true && !inBaseline(baseline, shiftPath.asHash)) {
    const id = pathShiftEventId('AS_PATH_SHIFT', sample.sourceId, sample.targetId, target.baselineEpoch, shiftPath.asHash);
    if (await raisedBefore(ctx, id, sample.measuredAt)) seenAsHashes.push(shiftPath.asHash);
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
  const shiftInput: SampleRuleInput = shiftPath === path ? input : { ...input, path: shiftPath };
  // Rule by rule, in registry order, so AS_PATH_SHIFT alone sees shiftPath.
  const drafts = rules.flatMap((r) => evaluate(r.type === 'AS_PATH_SHIFT' ? shiftInput : input, settings, [r]));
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
