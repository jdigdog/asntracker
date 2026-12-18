import {
  RateLimitedError,
  asHash,
  ipHash,
  makeMessage,
  rawKey,
  type CollectRequested,
  type Measurement,
  type ModuleContext,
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
import { fetchMessageId, measurementId, sampleMessageId, storageSafe } from './ids';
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

const probeCache = new WeakMap<ProbeProvider, { at: number; probes: Promise<ProbeInfo[]> }>();

export function cachedProbes(provider: ProbeProvider, nowMs: number): Promise<ProbeInfo[]> {
  const hit = probeCache.get(provider);
  if (hit && nowMs - hit.at < PROBE_LIST_TTL_MS) return hit.probes;
  const probes = provider.listProbes();
  probeCache.set(provider, { at: nowMs, probes });
  probes.catch(() => probeCache.delete(provider));
  return probes;
}

export const forgetProbes = (provider: ProbeProvider) => probeCache.delete(provider);

/* ---------- raw store ---------- */

const rawKind = (provider: ProbeProvider) => `probe/${provider.key}`;
const createRawKey = (provider: ProbeProvider, m: Pick<Measurement, 'id' | 'requestedAt'>) =>
  rawKey(rawKind(provider), m.requestedAt, `${storageSafe(m.id)}.create`);
const resultRawKey = (provider: ProbeProvider, m: Pick<Measurement, 'id' | 'requestedAt'>) => rawKey(rawKind(provider), m.requestedAt, storageSafe(m.id));

interface CreateRecord {
  selectors: ProbeSelector[];
  response: unknown;
}

/* ---------- stage create ---------- */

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

    let created: { providerRef: string; raw: unknown };
    try {
      created = await provider.createMeasurement({ host: target.host, spec: specOf(target), probes: selectors });
    } catch (e) {
      if (e instanceof RateLimitedError) return deferRateLimited(message, message.targetIds.slice(i), e, settings, ctx);
      // The probe list may be stale (e.g. a probe left); fetch it afresh on the retry.
      forgetProbes(provider);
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
    const record: CreateRecord = { selectors, response: created.raw };
    await ctx.raw.put(createRawKey(provider, measurement), JSON.stringify(record), { measurementId: id, stage: 'create' });
    await ctx.repos.measurements.create(measurement);
    ctx.log.info('collect: measurement created', { id, targetId, mode: message.mode, probes: selectors.length });
  }
}

function specOf(target: Target) {
  return { type: target.probeType, protocol: target.protocol, port: target.port };
}

/**
 * Rate limited: re-enqueue the remaining targets for when the provider allows it again, unless
 * by then the next round of the same mode is due anyway (then the round is skipped).
 */
async function deferRateLimited(
  message: CollectRequested,
  remaining: string[],
  e: RateLimitedError,
  settings: Settings,
  ctx: ModuleContext,
): Promise<void> {
  const now = ctx.clock.now().getTime();
  const parsed = e.retryAt ? Date.parse(e.retryAt) : NaN;
  const retryAt = Number.isFinite(parsed) && parsed > now ? parsed : now + MINUTE;
  const maxWait = message.reason === 'adhoc' ? ADHOC_MAX_WAIT_MINUTES : modePeriod(message.mode === 'adhoc' ? 'baseline' : message.mode, settings);
  const deadline = Date.parse(message.emittedAt) + maxWait * MINUTE;
  if (retryAt >= deadline) {
    ctx.log.warn('collect: rate limited past the next round; round skipped', { id: message.id, retryAt: iso(retryAt), targets: remaining.length });
    return;
  }
  const delaySeconds = Math.min(MAX_QUEUE_DELAY_SECONDS, Math.ceil((retryAt - now) / SECOND) + 1);
  ctx.log.warn('collect: rate limited; request deferred', { id: message.id, delaySeconds, targets: remaining.length });
  await ctx.bus.send({ ...message, targetIds: remaining }, { delaySeconds });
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

  await ctx.raw.put(resultRawKey(provider, m), JSON.stringify(result.raw ?? null), { measurementId: m.id, stage: 'result' });
  if (result.status === 'failed') {
    await failMeasurement(ctx, m, `provider: ${result.error}`, resultRawKey(provider, m));
    return;
  }
  const record = await readCreateRecord(ctx, provider, m);
  const selectors = record?.selectors ?? m.sourceIds.map((sourceId) => ({ sourceId, city: '' }));
  const owners = matchResults(selectors, result.results.map((r) => r.probe));
  const bySource = new Map<string, ProbeResult>();
  result.results.forEach((r, i) => {
    const owner = r.sourceId && m.sourceIds.includes(r.sourceId) ? r.sourceId : owners[i];
    if (owner && !bySource.has(owner)) bySource.set(owner, r);
    else ctx.log.warn('collect: result without a source slot; ignored', { id: m.id, probe: r.probe });
  });
  await writeSamples(ctx, m, bySource, resultRawKey(provider, m));
  await ctx.repos.measurements.markFetched(m.id, ctx.clock.now().toISOString());
}

async function readCreateRecord(ctx: ModuleContext, provider: ProbeProvider, m: Measurement): Promise<CreateRecord | null> {
  try {
    const body = await ctx.raw.get(createRawKey(provider, m));
    return body ? (JSON.parse(body) as CreateRecord) : null;
  } catch {
    return null;
  }
}

/**
 * Writes one sample per source of the measurement. A source with no result is recorded as
 * failed (no loss, no RTT). Paths are stored once per (ip_hash, as_hash). Emits one
 * sample.ingested per sample, with an id derived from the sample row so re-delivery is
 * recognised downstream.
 */
async function writeSamples(ctx: ModuleContext, m: Measurement, bySource: Map<string, ProbeResult>, rawKeyValue: string | null): Promise<void> {
  const target = await ctx.repos.targets.get(m.targetId);
  if (!target) {
    ctx.log.warn('collect: target gone; result not stored', { id: m.id, targetId: m.targetId });
    return;
  }
  const at = ctx.clock.now().toISOString();
  const messages: SampleIngested[] = [];
  for (const sourceId of m.sourceIds) {
    const r = bySource.get(sourceId) ?? null;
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
      reached: ok ? r.reached : null,
      lossPct: ok ? r.lossPct : null,
      rttAvgMs: ok ? r.rttAvgMs : null,
      rttWorstMs: ok ? r.rttWorstMs : null,
      probe: r?.probe ?? { asn: null, city: null, country: null, network: null },
      rawKey: rawKeyValue,
    };
    const inserted = await ctx.repos.samples.insertIfAbsent(sample);
    if (r && (r.probe.asn !== null || r.probe.city !== null)) await ctx.repos.sources.recordProbe(sourceId, r.probe, at);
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
export const FETCH_SWEEP_LIMIT = 500;

/**
 * Claims every measurement whose fetch is due: pushes its next fetch time out by the fetch
 * delay (a lease, so the next tick does not enqueue it again) and enqueues a fetch message.
 * Measurements out of attempts are marked failed.
 */
export async function sweepDueFetches(ctx: ModuleContext, at: Date): Promise<{ enqueued: number; failed: number }> {
  const settings = await ctx.settings.all();
  const due = await ctx.repos.measurements.listDue(at.toISOString(), FETCH_SWEEP_LIMIT);
  const lease = settings['collect.fetch_delay_seconds'] * SECOND;
  const maxAttempts = settings['collect.max_fetch_attempts'];
  const messages: CollectRequested[] = [];
  const campaignOf = new Map<string, string>();
  let failed = 0;
  for (const m of due) {
    if (m.attempts >= maxAttempts) {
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
  return { enqueued: messages.length, failed };
}

async function campaignFor(ctx: ModuleContext, targetId: string, cache: Map<string, string>): Promise<string> {
  let id = cache.get(targetId);
  if (id === undefined) {
    id = (await ctx.repos.targets.get(targetId))?.campaignId ?? 'unknown';
    cache.set(targetId, id);
  }
  return id;
}
