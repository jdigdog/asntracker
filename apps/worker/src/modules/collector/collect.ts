import {
  RateLimitedError,
  asHash,
  ipHash,
  makeMessage,
  rawKey,
  type CollectRequested,
  type Measurement,
  type ModuleContext,
  type ProbeIdentity,
  type ProbeInfo,
  type ProbeProvider,
  type ProbeResult,
  type ProbeSelector,
  type SampleIngested,
  type SampleInput,
  type Settings,
  type Target,
} from '@routemon/contracts';
import { modePeriod } from './cadence';
import { deferralCount, deferredMessageId, fetchMessageId, measurementId, sampleMessageId, storageSafe } from './ids';
import { matchResults, selectSources } from './selection';

/**
 * Two-tick collection. Stage create starts one measurement per target and stores it as
 * pending; stage fetch (enqueued by a later cron tick) collects the result and writes samples.
 * No invocation waits on a measurement.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** Longest delay a queue accepts. */
const MAX_QUEUE_DELAY_SECONDS = 12 * 60 * 60;
/** How long a fetched probe list is reused within one isolate. */
export const PROBE_LIST_TTL_MS = 15 * MINUTE;
/** How long an admin test request may wait out a rate limit. */
const ADHOC_MAX_WAIT_MINUTES = 60;

const iso = (ms: number) => new Date(ms).toISOString();

/* ---------- probe list cache ---------- */

/**
 * Probe lists by provider key, at module scope so every provider instance built in the same
 * isolate (one per invocation) shares it.
 */
const probeCache = new Map<string, { at: number; probes: Promise<ProbeInfo[]> }>();

export function cachedProbes(provider: ProbeProvider, nowMs: number): Promise<ProbeInfo[]> {
  const hit = probeCache.get(provider.key);
  if (hit && nowMs >= hit.at && nowMs - hit.at < PROBE_LIST_TTL_MS) return hit.probes;
  const probes = provider.listProbes();
  const entry = { at: nowMs, probes };
  probeCache.set(provider.key, entry);
  probes.catch(() => {
    if (probeCache.get(provider.key) === entry) probeCache.delete(provider.key);
  });
  return probes;
}

export const forgetProbes = (provider: ProbeProvider) => probeCache.delete(provider.key);

/** Empties the probe list cache (tests). */
export const clearProbeCache = () => probeCache.clear();

/* ---------- raw store ---------- */

const rawKind = (provider: ProbeProvider) => `probe/${provider.key}`;
/** Create record, dated by the round (the message's emittedAt) so a redelivery finds it. */
const createRawKey = (provider: ProbeProvider, roundAt: string, id: string) => rawKey(rawKind(provider), roundAt, `${storageSafe(id)}.create`);
const resultRawKey = (provider: ProbeProvider, m: Pick<Measurement, 'id' | 'requestedAt'>) => rawKey(rawKind(provider), m.requestedAt, storageSafe(m.id));

/**
 * Create record for one measurement, written before and after the POST:
 *   posting   written before the POST; if it is still there on redelivery, the outcome is
 *             unknown and the round is skipped rather than POSTed again
 *   released  the provider refused the request; a redelivery may POST
 *   accepted  the provider accepted it; a redelivery restores the measurement row from it
 */
type CreateRecord =
  | { state: 'posting'; at: string }
  | { state: 'released'; at: string; reason: string }
  | { state: 'accepted'; at: string; measurement: Measurement; selectors: ProbeSelector[]; response: unknown };

async function readJson<T>(ctx: ModuleContext, key: string): Promise<T | null> {
  const body = await ctx.raw.get(key);
  if (body === null) return null;
  try {
    return JSON.parse(body) as T;
  } catch {
    return null;
  }
}

/* ---------- stage create ---------- */

type CreateFailure = 'rate_limited' | 'rejected' | 'server_error' | 'outcome_unknown';

/**
 * 5xx statuses that come from the provider's own origin and mean it did not run the request:
 * 500 (internal error) and 503 (unavailable). Any other 5xx, notably a gateway or proxy status
 * (502, 504, 520-524), may be sent after the origin accepted the measurement.
 */
const DEFINITE_SERVER_ERRORS: ReadonlySet<number> = new Set([500, 503]);

/**
 * Why a create failed. Only a definite refusal lets the round be POSTed again: a rate limit, a
 * 4xx, or a 500 or 503. A 2xx without an id, any other 5xx, a timeout or a network error may
 * mean the provider is running the measurement already.
 */
function classifyCreateError(e: unknown): CreateFailure {
  if (e instanceof RateLimitedError) return 'rate_limited';
  const status = (e as { status?: unknown } | null)?.status;
  if (typeof status === 'number') {
    if (status >= 400 && status < 500) return 'rejected';
    if (DEFINITE_SERVER_ERRORS.has(status)) return 'server_error';
  }
  return 'outcome_unknown';
}

export async function handleCreate(message: CollectRequested, ctx: ModuleContext): Promise<void> {
  const provider = ctx.providers.probe;
  if (!provider) {
    ctx.log.warn('collect: no probe provider configured; request dropped', { id: message.id });
    return;
  }
  const campaign = await ctx.repos.campaigns.get(message.campaignId);
  if (!campaign) {
    ctx.log.warn('collect: unknown campaign; request dropped', { id: message.id, campaignId: message.campaignId });
    return;
  }
  const settings = await ctx.settings.all();
  const sources = await ctx.repos.sources.list(campaign.id);

  for (let i = 0; i < message.targetIds.length; i++) {
    const targetId = message.targetIds[i]!;
    const id = measurementId(message, targetId);
    // Re-delivery: the measurement already exists, nothing to do.
    if (await ctx.repos.measurements.get(id)) continue;

    const recordKey = createRawKey(provider, message.emittedAt, id);
    const prior = await readJson<CreateRecord>(ctx, recordKey);
    if (prior?.state === 'accepted') {
      // Accepted earlier but the row was not written: restore it, never POST again.
      await ctx.repos.measurements.create(prior.measurement);
      ctx.log.warn('collect: measurement row restored from its create record', { id, providerRef: prior.measurement.providerRef });
      continue;
    }
    if (prior?.state === 'posting') {
      ctx.log.error('collect: an earlier create for this round has an unknown outcome; round skipped, not POSTed again', { id, since: prior.at });
      continue;
    }

    const target = await ctx.repos.targets.get(targetId);
    if (!target || target.campaignId !== campaign.id || (message.reason === 'scheduled' && (!target.enabled || target.state === 'retired'))) {
      ctx.log.warn('collect: target not collectable; skipped', { id: message.id, targetId });
      continue;
    }

    const now = ctx.clock.now().getTime();
    let probes: ProbeInfo[];
    try {
      probes = await cachedProbes(provider, now);
    } catch (e) {
      if (e instanceof RateLimitedError) return deferRateLimited(message, message.targetIds.slice(i), e, settings, ctx);
      throw e;
    }
    const selection = selectSources(sources, probes, { excludedAsns: campaign.excludedSourceAsns }, message.sourceIds);
    if (selection.empty.length > 0) {
      ctx.log.warn('collect: source slots without an eligible probe', { targetId, slots: selection.empty.map((s) => s.id) });
    }
    if (selection.chosen.length === 0) {
      ctx.log.error('collect: no eligible probe for any source slot; measurement skipped', { id: message.id, targetId });
      continue;
    }
    const selectors = selection.chosen.map((c) => c.selector);

    // Marker first: if this write fails nothing was POSTed and the retry is safe.
    await ctx.raw.put(recordKey, JSON.stringify({ state: 'posting', at: iso(now) } satisfies CreateRecord), { measurementId: id, stage: 'create' });

    let created: { providerRef: string; raw: unknown };
    try {
      created = await provider.createMeasurement({ host: target.host, spec: specOf(target), probes: selectors });
    } catch (e) {
      const kind = classifyCreateError(e);
      if (kind === 'outcome_unknown') {
        // The marker stays at posting, so a redelivery skips this round too.
        ctx.log.error('collect: create outcome unknown; round skipped, not POSTed again', { id, targetId, error: String(e) });
        continue;
      }
      await release(ctx, recordKey, id, `${kind}: ${String(e)}`);
      if (kind === 'rate_limited') return deferRateLimited(message, message.targetIds.slice(i), e as RateLimitedError, settings, ctx);
      // The probe list may be stale (e.g. a probe left); fetch it afresh next time.
      forgetProbes(provider);
      if (kind === 'rejected') {
        // Deterministic refusal: retrying the same request would fail the same way.
        ctx.log.error('collect: provider rejected the measurement; round failed', { id, targetId, error: String(e) });
        continue;
      }
      throw e;
    }

    const measurement: Measurement = {
      id,
      providerRef: created.providerRef,
      targetId,
      sourceIds: selectors.map((s) => s.sourceId),
      mode: message.mode,
      reason: message.reason,
      requestId: message.requestId ?? null,
      requestedAt: iso(now),
      status: 'pending',
      attempts: 0,
      nextFetchAt: iso(now + settings['collect.fetch_delay_seconds'] * SECOND),
      error: null,
    };
    // From here on the provider is running it: no failure may lead to another POST.
    const record: CreateRecord = { state: 'accepted', at: iso(now), measurement, selectors, response: created.raw };
    let recordStored = true;
    try {
      await ctx.raw.put(recordKey, JSON.stringify(record), { measurementId: id, stage: 'create' });
    } catch (e) {
      recordStored = false;
      ctx.log.error('collect: create record not stored after the provider accepted the measurement', { id, providerRef: created.providerRef, error: String(e) });
    }
    try {
      await ctx.repos.measurements.create(measurement);
    } catch (e) {
      if (recordStored) {
        // Throw so the queue redelivers: the redelivery restores the row from the accepted
        // record without POSTing. Targets after this one are created on that redelivery.
        ctx.log.error('collect: measurement row not stored after the provider accepted it; redelivery restores it from the create record', {
          id,
          providerRef: created.providerRef,
          error: String(e),
        });
        throw e;
      }
      // Nothing to restore from: the marker is still at posting, so a redelivery would only
      // skip this round. Go on with the other targets.
      ctx.log.error('collect: measurement row and create record both lost after the provider accepted it; round skipped', {
        id,
        providerRef: created.providerRef,
        error: String(e),
      });
      continue;
    }
    ctx.log.info('collect: measurement created', { id, targetId, mode: message.mode, probes: selectors.length });
  }
}

async function release(ctx: ModuleContext, key: string, id: string, reason: string): Promise<void> {
  try {
    await ctx.raw.put(key, JSON.stringify({ state: 'released', at: ctx.clock.now().toISOString(), reason } satisfies CreateRecord), {
      measurementId: id,
      stage: 'create',
    });
  } catch (e) {
    // The marker stays at posting: a redelivery skips the round instead of POSTing. Safe.
    ctx.log.error('collect: could not release the create marker', { id, error: String(e) });
  }
}

function specOf(target: Target) {
  return { type: target.probeType, protocol: target.protocol, port: target.port };
}

/** Backoff for a rate limit that does not say when to retry: 1, 2, 4 ... minutes, at most 30. */
export function rateLimitBackoffSeconds(deferrals: number): number {
  return Math.min(30 * 60, 60 * 2 ** Math.max(0, deferrals));
}

/**
 * Rate limited: re-enqueue the remaining targets for when the provider allows it again, unless
 * by then the next round of the same mode is due anyway (then the round is skipped). Without a
 * retry time the delay doubles with each deferral; the count travels in the message id.
 */
async function deferRateLimited(
  message: CollectRequested,
  remaining: string[],
  e: RateLimitedError,
  settings: Settings,
  ctx: ModuleContext,
): Promise<void> {
  const now = ctx.clock.now().getTime();
  const deferrals = deferralCount(message.id);
  const parsed = e.retryAt ? Date.parse(e.retryAt) : NaN;
  const retryAt = Number.isFinite(parsed) && parsed > now ? parsed : now + rateLimitBackoffSeconds(deferrals) * SECOND;
  const maxWait = message.reason === 'adhoc' ? ADHOC_MAX_WAIT_MINUTES : modePeriod(message.mode === 'adhoc' ? 'baseline' : message.mode, settings);
  const deadline = Date.parse(message.emittedAt) + maxWait * MINUTE;
  if (retryAt >= deadline) {
    ctx.log.warn('collect: rate limited past the next round; round skipped', { id: message.id, retryAt: iso(retryAt), targets: remaining.length });
    return;
  }
  const delaySeconds = Math.min(MAX_QUEUE_DELAY_SECONDS, Math.ceil((retryAt - now) / SECOND) + 1);
  ctx.log.warn('collect: rate limited; request deferred', { id: message.id, delaySeconds, deferrals: deferrals + 1, targets: remaining.length });
  await ctx.bus.send({ ...message, id: deferredMessageId(message.id, deferrals + 1), targetIds: remaining }, { delaySeconds });
}

/* ---------- stage fetch ---------- */

export async function handleFetch(message: CollectRequested, ctx: ModuleContext): Promise<void> {
  const provider = ctx.providers.probe;
  if (!provider || !message.measurementId) return;
  const m = await ctx.repos.measurements.get(message.measurementId);
  // Re-delivery after the result was stored, or a measurement that was given up.
  if (!m || m.status !== 'pending') return;

  let result;
  try {
    result = await provider.fetchResult(m.providerRef);
  } catch (e) {
    if (e instanceof RateLimitedError) {
      // The cron lease brings it back on a later tick.
      ctx.log.warn('collect: rate limited while fetching; will retry', { id: m.id });
      return;
    }
    throw e;
  }
  if (result.status === 'pending') return;

  const resultKey = resultRawKey(provider, m);
  await ctx.raw.put(resultKey, JSON.stringify(result.raw ?? null), { measurementId: m.id, stage: 'result' });
  if (result.status === 'failed') {
    await failMeasurement(ctx, m, `provider: ${result.error}`, resultKey);
    return;
  }
  const record = await readAcceptedRecord(ctx, provider, m);
  const selectors = record?.selectors ?? m.sourceIds.map((sourceId) => ({ sourceId, city: '' }));
  const owners = matchResults(selectors, result.results.map((r) => r.probe));
  const bySource = new Map<string, ProbeResult>();
  result.results.forEach((r, i) => {
    const owner = r.sourceId && m.sourceIds.includes(r.sourceId) ? r.sourceId : owners[i];
    if (owner && !bySource.has(owner)) bySource.set(owner, r);
    else ctx.log.warn('collect: result without a source slot; ignored', { id: m.id, probe: r.probe });
  });
  await writeSamples(ctx, m, bySource, resultKey);
  await ctx.repos.measurements.markFetched(m.id, ctx.clock.now().toISOString());
}

/**
 * The accepted create record holds the selectors used to pair results with slots. It is dated
 * by the round; a deferred create can be requested on the day after its round.
 */
async function readAcceptedRecord(ctx: ModuleContext, provider: ProbeProvider, m: Measurement): Promise<Extract<CreateRecord, { state: 'accepted' }> | null> {
  const requested = Date.parse(m.requestedAt);
  for (const at of [m.requestedAt, iso(requested - 24 * 60 * MINUTE)]) {
    try {
      const r = await readJson<CreateRecord>(ctx, createRawKey(provider, at, m.id));
      if (r?.state === 'accepted') return r;
    } catch {
      return null;
    }
  }
  return null;
}

const sameProbe = (a: ProbeIdentity | null | undefined, b: ProbeIdentity) =>
  !!a && a.asn === b.asn && a.city === b.city && a.country === b.country && a.network === b.network;

/** A result from a probe on an excluded network is never stored as a measurement of the path. */
function excludedResult(r: ProbeResult): ProbeResult {
  return { ...r, status: 'failed', reached: null, lossPct: null, rttAvgMs: null, rttWorstMs: null, hops: [] };
}

/**
 * Writes one sample per source of the measurement. A source with no result is recorded as
 * failed (no loss, no RTT). A result from a probe on an excluded network is recorded as failed.
 * Paths are stored once per (ip_hash, as_hash). Emits one sample.ingested per sample, with an
 * id derived from the sample row so re-delivery is recognised downstream.
 *
 * D1 queries: 3 reads (target, campaign, sources), then per source at most 2 for the path,
 * 2 for the sample and 1 for the probe record.
 */
async function writeSamples(ctx: ModuleContext, m: Measurement, bySource: Map<string, ProbeResult>, rawKeyValue: string | null): Promise<void> {
  const target = await ctx.repos.targets.get(m.targetId);
  if (!target) {
    ctx.log.warn('collect: target gone; result not stored', { id: m.id, targetId: m.targetId });
    return;
  }
  const campaign = await ctx.repos.campaigns.get(target.campaignId);
  const excluded = campaign?.excludedSourceAsns ?? [];
  const lastProbe = new Map((await ctx.repos.sources.list(target.campaignId)).map((s) => [s.id, s.lastProbe]));
  const at = ctx.clock.now().toISOString();
  const messages: SampleIngested[] = [];
  for (const sourceId of m.sourceIds) {
    let r = bySource.get(sourceId) ?? null;
    const onExcludedNetwork = r !== null && r.probe.asn !== null && excluded.includes(r.probe.asn);
    if (r && onExcludedNetwork) {
      ctx.log.error('collect: result came from a probe on an excluded network; stored as failed', { id: m.id, sourceId, probeAsn: r.probe.asn });
      r = excludedResult(r);
    }
    let pathId: number | null = null;
    if (r && r.status === 'ok' && r.hops.length > 0) {
      const path = await ctx.repos.paths.insertIfAbsent({
        ipHash: await ipHash(r.hops),
        asHash: await asHash(r.hops),
        hops: r.hops,
        hopCount: r.hops.length,
        firstSeenAt: m.requestedAt,
        enrichedAt: null,
      });
      pathId = path.id;
    }
    const ok = r !== null && r.status === 'ok';
    const sample: SampleInput = {
      measurementId: m.id,
      sourceId,
      targetId: m.targetId,
      regionId: target.regionId,
      mode: m.mode,
      scheduledAt: m.requestedAt,
      measuredAt: m.requestedAt,
      status: r ? r.status : 'failed',
      pathId,
      resolvedAddress: r?.resolvedAddress ?? null,
      // Only a complete result carries reachability, loss and RTT; anything else is never loss.
      reached: ok ? r!.reached : null,
      lossPct: ok ? r!.lossPct : null,
      rttAvgMs: ok ? r!.rttAvgMs : null,
      rttWorstMs: ok ? r!.rttWorstMs : null,
      probe: r?.probe ?? { asn: null, city: null, country: null, network: null },
      rawKey: rawKeyValue,
    };
    const inserted = await ctx.repos.samples.insertIfAbsent(sample);
    const known = r !== null && (r.probe.asn !== null || r.probe.city !== null);
    if (r && known && !onExcludedNetwork && !sameProbe(lastProbe.get(sourceId), r.probe)) {
      await ctx.repos.sources.recordProbe(sourceId, r.probe, at);
    }
    messages.push(
      makeMessage('sample.ingested', {
        id: sampleMessageId(inserted.id),
        emittedAt: at,
        campaignId: target.campaignId,
        sampleId: inserted.id,
        targetId: m.targetId,
        sourceId,
        regionId: target.regionId,
        pathId,
      }),
    );
  }
  if (messages.length > 0) await ctx.bus.sendBatch(messages);
}

/** Marks a measurement failed and records a failed sample for each of its sources. */
export async function failMeasurement(ctx: ModuleContext, m: Measurement, error: string, rawKeyValue: string | null = null): Promise<void> {
  await writeSamples(ctx, m, new Map(), rawKeyValue);
  await ctx.repos.measurements.reschedule(m.id, null, error);
  ctx.log.warn('collect: measurement failed', { id: m.id, error });
}

/* ---------- fetch sweep (called from cron) ---------- */

/** Most pending measurements claimed per tick. */
export const FETCH_SWEEP_LIMIT = 100;
/** Most measurements given up per tick; the rest stay due and are given up on later ticks. */
export const MAX_FAILURES_PER_TICK = 5;

/**
 * Claims every measurement whose fetch is due: pushes its next fetch time out by the fetch
 * delay (a lease, so the next tick does not enqueue it again) and enqueues a fetch message.
 * Measurements out of attempts are marked failed, at most MAX_FAILURES_PER_TICK per tick; the
 * rest of them are pushed out by the same lease so they do not fill the next tick's page.
 *
 * D1 queries, worst case: 1 listDue, 1 lease write per claimed or pushed-out row (<= 100), 1 target
 * read per distinct target (<= 100), and per failure 3 + 2 per source + 1 (<= 48 for 22
 * sources, so <= 240 for 5 failures): under 450 per tick.
 */
export async function sweepDueFetches(ctx: ModuleContext, at: Date): Promise<{ enqueued: number; failed: number; deferredFailures: number }> {
  const settings = await ctx.settings.all();
  const due = await ctx.repos.measurements.listDue(at.toISOString(), FETCH_SWEEP_LIMIT);
  const lease = settings['collect.fetch_delay_seconds'] * SECOND;
  const maxAttempts = settings['collect.max_fetch_attempts'];
  const messages: CollectRequested[] = [];
  const campaignOf = new Map<string, string>();
  let failed = 0;
  let deferredFailures = 0;
  for (const m of due) {
    if (m.attempts >= maxAttempts) {
      if (failed >= MAX_FAILURES_PER_TICK) {
        // Push it out of the due set for one lease, so rows still to be fetched are not crowded
        // out of the sweep by rows that only wait to be given up.
        await ctx.repos.measurements.reschedule(m.id, iso(at.getTime() + lease), null);
        deferredFailures += 1;
        continue;
      }
      await failMeasurement(ctx, m, `no result after ${m.attempts} fetch attempts`);
      failed += 1;
      continue;
    }
    await ctx.repos.measurements.reschedule(m.id, iso(at.getTime() + lease), null);
    messages.push(
      makeMessage('collect.requested', {
        id: fetchMessageId(m.id, m.attempts + 1),
        emittedAt: at.toISOString(),
        campaignId: await campaignFor(ctx, m.targetId, campaignOf),
        stage: 'fetch',
        mode: m.mode,
        reason: m.reason,
        targetIds: [m.targetId],
        measurementId: m.id,
        ...(m.requestId ? { requestId: m.requestId } : {}),
      }),
    );
  }
  if (messages.length > 0) await ctx.bus.sendBatch(messages);
  if (deferredFailures > 0) ctx.log.warn('collect: failure cap reached; more measurements are given up next tick', { deferredFailures });
  return { enqueued: messages.length, failed, deferredFailures };
}

async function campaignFor(ctx: ModuleContext, targetId: string, cache: Map<string, string>): Promise<string> {
  let id = cache.get(targetId);
  if (id === undefined) {
    id = (await ctx.repos.targets.get(targetId))?.campaignId ?? 'unknown';
    cache.set(targetId, id);
  }
  return id;
}
