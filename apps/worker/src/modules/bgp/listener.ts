import {
  makeMessage,
  regionMode,
  type BgpUpdateInput,
  type DurableHandler,
  type DurableState,
  type ModuleContext,
  type QueueMessage,
  type Region,
  type Settings,
  type StreamFilter,
  type StreamHandlers,
  type StreamSubscription,
} from '@routemon/contracts';
import { within } from './cidr';
import { updatesMessageId } from './ids';
import { regionLookup } from './regions';

/**
 * Stream listener: the behaviour of the worker's `streamListener` Durable Object, one object per
 * campaign (named by campaign id). It holds one stream socket, and only while some region of the
 * campaign is in window mode (window start - cadence.window.margin_minutes .. window end +
 * margin), or during a daily run (bgp.stream.daily_runs_utc, each bgp.stream.daily_run_minutes
 * long) before the first window. Outside those it holds no socket and sleeps on an alarm set for
 * the next start.
 *
 * While listening:
 *  - updates are buffered and written with bgpUpdates.insertBatch in batches of at most
 *    `maxBatch` rows (flushed when full, after `flushDelayMs`, and on every alarm), and each
 *    stored batch emits one bgp.ingested (kind updates);
 *  - a dropped socket opens a "stream" coverage gap and reconnects with exponential back-off;
 *    the gap closes when the socket is back. The alarm runs every `watchdogMs` as a watchdog;
 *  - if the object restarts while it should be listening, a gap from the last activity is
 *    recorded and the socket reopened.
 *
 * Requests: POST /arm {"campaignId"} stores the campaign and evaluates now; GET /status.
 */

export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ListenerOptions {
  timers?: TimerApi;
  flushDelayMs?: number;
  watchdogMs?: number;
  /** Rows per insertBatch call; at most the repository's batch limit. */
  maxBatch?: number;
  /** Rows held in memory while storage is failing; older rows beyond this are dropped as a gap. */
  maxBuffer?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** A connection that lasts this long (or delivers updates) resets the reconnect back-off. */
  stableMs?: number;
}

export const DEFAULTS = {
  flushDelayMs: 2_000,
  watchdogMs: 60_000,
  maxBatch: 500,
  maxBuffer: 5_000,
  backoffBaseMs: 1_000,
  backoffMaxMs: 60_000,
  stableMs: 60_000,
} as const;

const KEY_CAMPAIGN = 'campaignId';
const KEY_RUNNING = 'running';
const KEY_ACTIVITY = 'lastActivityAt';
const RECENT_KEYS = 20_000;
const MINUTE = 60_000;

type ListenSettings = Pick<
  Settings,
  'cadence.window.margin_minutes' | 'cadence.settle.hours' | 'bgp.stream.daily_runs_utc' | 'bgp.stream.daily_run_minutes'
>;

const DAY = 24 * 60 * MINUTE;

/**
 * When listening for the campaign's first window starts (earliest window start minus the margin),
 * or null. Disabled regions count too, so disabling a region after its window does not bring the
 * daily runs back.
 */
function firstWindowListenStart(regions: readonly Region[], settings: ListenSettings): number | null {
  const margin = settings['cadence.window.margin_minutes'] * MINUTE;
  let first: number | null = null;
  for (const r of regions) {
    const start = Date.parse(r.windowStart) - margin;
    if (first === null || start < first) first = start;
  }
  return first;
}

/** Offsets from UTC midnight (ms) of the configured daily runs. */
function dailyRunOffsets(settings: ListenSettings): number[] {
  return (settings['bgp.stream.daily_runs_utc'] ?? []).map((hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return (h! * 60 + m!) * MINUTE;
  });
}

/**
 * True when a daily run (bgp.stream.daily_runs_utc, each lasting bgp.stream.daily_run_minutes)
 * covers `now` and `now` is before the campaign's first window listen start. Daily runs stop
 * once the first window is reached; window listening takes over from there.
 */
export function inDailyRun(regions: readonly Region[], now: Date, settings: ListenSettings): boolean {
  const first = firstWindowListenStart(regions, settings);
  const t = now.getTime();
  if (first === null || t >= first) return false;
  const length = settings['bgp.stream.daily_run_minutes'] * MINUTE;
  const midnight = Math.floor(t / DAY) * DAY;
  // A run that started yesterday may still be going.
  return dailyRunOffsets(settings).some((off) =>
    [midnight + off, midnight - DAY + off].some((start) => t >= start && t < start + length && start < first),
  );
}

/** The next daily run start after `now` that falls before the first window listen start, or null. */
function nextDailyRunStart(regions: readonly Region[], now: Date, settings: ListenSettings): number | null {
  const first = firstWindowListenStart(regions, settings);
  const t = now.getTime();
  if (first === null || t >= first) return null;
  const midnight = Math.floor(t / DAY) * DAY;
  let best: number | null = null;
  for (const off of dailyRunOffsets(settings)) {
    for (const start of [midnight + off, midnight + DAY + off]) {
      if (start > t && start < first && (best === null || start < best)) best = start;
    }
  }
  return best;
}

/** True when any enabled region of the campaign is in window mode at `now`, or a daily run is on. */
export function shouldListen(regions: readonly Region[], now: Date, settings: ListenSettings): boolean {
  return regions.some((r) => r.enabled && regionMode(r, now, settings) === 'window') || inDailyRun(regions, now, settings);
}

/** The next instant after `now` at which listening starts (a daily run, or window start minus the margin), or null. */
export function nextListenStart(regions: readonly Region[], now: Date, settings: ListenSettings): Date | null {
  const margin = settings['cadence.window.margin_minutes'] * MINUTE;
  let best: number | null = nextDailyRunStart(regions, now, settings);
  for (const r of regions) {
    if (!r.enabled) continue;
    const start = Date.parse(r.windowStart) - margin;
    if (start > now.getTime() && (best === null || start < best)) best = start;
  }
  return best === null ? null : new Date(best);
}

export interface ListenerStatus {
  campaignId: string | null;
  listening: boolean;
  connected: boolean;
  buffered: number;
  nextAlarm: string | null;
  openGap: boolean;
}

interface Session {
  campaignId: string;
  ctx: ModuleContext;
  state: DurableState;
  filter: StreamFilter;
  lookup: (prefix: string) => string | null;
  subscription: StreamSubscription | null;
  connecting: boolean;
  stopping: boolean;
  attempts: number;
  /** When the current socket was opened (epoch ms), or null while disconnected. */
  connectedAt: number | null;
  reconnectTimer: unknown;
  /** When the pending reconnect should have run (epoch ms). */
  reconnectDueAt: number;
  flushTimer: unknown;
  buffer: BgpUpdateInput[];
  recent: Set<string>;
  unsent: QueueMessage[];
  gapId: string | null;
  /** Serialises gap writes so open and close never race. */
  gapChain: Promise<void>;
  flushChain: Promise<void>;
}

const defaultTimers: TimerApi = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

export interface StreamListener extends DurableHandler {
  /** Test hook: the live session for an object id. */
  session(id: string): { buffered: number; connected: boolean; gapId: string | null } | null;
  /** Test hook: wait for pending flushes and gap writes. */
  settle(id: string): Promise<void>;
}

export function createStreamListener(options: ListenerOptions = {}): StreamListener {
  const o = { ...DEFAULTS, ...options };
  const timers = options.timers ?? defaultTimers;
  const sessions = new Map<string, Session>();
  const locks = new Map<string, Promise<unknown>>();

  /** Runs evaluations of one object one at a time. */
  function exclusive<T>(id: string, run: () => Promise<T>): Promise<T> {
    const prev = locks.get(id) ?? Promise.resolve();
    const next = prev.then(run, run);
    locks.set(
      id,
      next.catch(() => {}),
    );
    return next;
  }

  /* ---------- gaps ---------- */

  function openGap(s: Session, startedAt: string, reason: string): Promise<void> {
    s.gapChain = s.gapChain.then(async () => {
      if (s.gapId) return;
      try {
        const gap = await s.ctx.repos.coverageGaps.open('stream', startedAt, reason.slice(0, 500));
        s.gapId = gap.id;
        s.ctx.log.warn('bgp: stream coverage gap opened', { campaignId: s.campaignId, startedAt, reason });
      } catch (e) {
        s.ctx.log.error('bgp: could not record stream gap', { error: String(e) });
      }
    });
    return s.gapChain;
  }

  function closeGap(s: Session, endedAt: string): Promise<void> {
    s.gapChain = s.gapChain.then(async () => {
      if (!s.gapId) return;
      try {
        await s.ctx.repos.coverageGaps.close(s.gapId, endedAt);
        s.ctx.log.info('bgp: stream coverage gap closed', { campaignId: s.campaignId, endedAt });
        s.gapId = null;
      } catch (e) {
        s.ctx.log.error('bgp: could not close stream gap', { error: String(e) });
      }
    });
    return s.gapChain;
  }

  /**
   * Records a gap that is already over (rows dropped or lost), without touching the session's
   * open outage gap. Serialised with the other gap writes.
   */
  function recordClosedGap(s: Session, startedAt: string, endedAt: string, reason: string): Promise<void> {
    s.gapChain = s.gapChain.then(async () => {
      try {
        const gap = await s.ctx.repos.coverageGaps.open('stream', startedAt, reason.slice(0, 500));
        await s.ctx.repos.coverageGaps.close(gap.id, endedAt < startedAt ? startedAt : endedAt);
        s.ctx.log.warn('bgp: stream rows lost; gap recorded', { campaignId: s.campaignId, startedAt, endedAt, reason });
      } catch (e) {
        s.ctx.log.error('bgp: could not record stream gap', { error: String(e) });
      }
    });
    return s.gapChain;
  }

  const span = (rows: readonly BgpUpdateInput[]) => {
    let from = rows[0]!.observedAt;
    let to = from;
    for (const r of rows) {
      if (r.observedAt < from) from = r.observedAt;
      if (r.observedAt > to) to = r.observedAt;
    }
    return { from, to };
  };

  /* ---------- buffering and writes ---------- */

  function ingest(s: Session, updates: BgpUpdateInput[]): void {
    if (s.stopping) return;
    for (const u of updates) {
      if (s.recent.has(u.messageKey)) continue;
      s.recent.add(u.messageKey);
      if (s.recent.size > RECENT_KEYS) s.recent.delete(s.recent.values().next().value as string);
      s.buffer.push({ ...u, regionId: s.lookup(u.prefix) });
    }
    if (s.buffer.length > o.maxBuffer) {
      const dropped = s.buffer.splice(0, s.buffer.length - o.maxBuffer);
      const { from, to } = span(dropped);
      void recordClosedGap(s, from, to, `buffer overflow: ${dropped.length} updates dropped`);
    }
    if (s.buffer.length >= o.maxBatch) void flush(s);
    else if (s.buffer.length > 0) scheduleFlush(s, o.flushDelayMs);
  }

  function scheduleFlush(s: Session, delayMs: number): void {
    if (s.flushTimer !== null || s.stopping) return;
    s.flushTimer = timers.setTimeout(() => {
      s.flushTimer = null;
      void flush(s);
    }, delayMs);
  }

  /**
   * Writes one batch (or, when stopping, everything). A backlog continues on the next timer, so
   * one event never issues more than one batch of D1 statements.
   */
  function flush(s: Session, maxBatches = 1): Promise<void> {
    s.flushChain = s.flushChain.then(() => writeBuffered(s, maxBatches)).catch((e) => s.ctx.log.error('bgp: stream flush failed', { error: String(e) }));
    return s.flushChain;
  }

  async function writeBuffered(s: Session, maxBatches: number): Promise<void> {
    if (s.flushTimer !== null) {
      timers.clearTimeout(s.flushTimer);
      s.flushTimer = null;
    }
    const now = s.ctx.clock.now().toISOString();
    while (s.unsent.length > 0) {
      await s.ctx.bus.send(s.unsent[0]!);
      s.unsent.shift();
    }
    let wrote = false;
    for (let n = 0; n < maxBatches && s.buffer.length > 0; n++) {
      const batch = s.buffer.slice(0, o.maxBatch);
      let ids: number[];
      try {
        ids = await s.ctx.repos.bgpUpdates.insertBatch(batch);
      } catch (e) {
        s.ctx.log.error('bgp: storing stream updates failed', { rows: batch.length, error: String(e) });
        if (s.stopping) {
          // Final flush: nothing will retry these rows, so record them as a gap instead of
          // dropping them silently.
          const lost = s.buffer.splice(0, s.buffer.length);
          const { from, to } = span(lost);
          await recordClosedGap(s, from, to, `storing failed at stop: ${lost.length} updates lost`);
          break;
        }
        // Keep the rows; the next flush (timer or alarm) retries.
        scheduleFlush(s, o.flushDelayMs);
        break;
      }
      s.buffer.splice(0, batch.length);
      wrote = true;
      if (ids.length === 0) continue;
      const prefixes = new Set(batch.map((u) => u.prefix));
      const regionIds = new Set(batch.map((u) => u.regionId));
      const message = makeMessage('bgp.ingested', {
        id: updatesMessageId(s.campaignId, ids),
        emittedAt: now,
        campaignId: s.campaignId,
        kind: 'updates',
        prefix: prefixes.size === 1 ? [...prefixes][0]! : null,
        regionId: regionIds.size === 1 ? [...regionIds][0]! : null,
        updateIds: ids,
      });
      try {
        await s.ctx.bus.send(message);
      } catch (e) {
        s.unsent.push(message);
        s.ctx.log.error('bgp: bgp.ingested send failed; will retry', { error: String(e) });
      }
    }
    if (s.buffer.length > 0) scheduleFlush(s, 0);
    if (wrote) await s.state.storage.put(KEY_ACTIVITY, now);
  }

  /* ---------- socket lifecycle ---------- */

  function handlers(s: Session): StreamHandlers {
    return {
      onUpdates: (updates) => {
        // Data is flowing: this connection is good, so the next drop starts back-off afresh.
        if (updates.length > 0) s.attempts = 0;
        ingest(s, updates);
      },
      onGap: (gap) => openGap(s, gap.startedAt, gap.reason),
      onClose: (reason) => {
        s.subscription = null;
        if (s.connectedAt !== null && s.ctx.clock.now().getTime() - s.connectedAt >= o.stableMs) s.attempts = 0;
        s.connectedAt = null;
        if (s.stopping) return;
        s.ctx.log.warn('bgp: stream closed; reconnecting', { campaignId: s.campaignId, reason });
        scheduleReconnect(s);
      },
    };
  }

  function scheduleReconnect(s: Session): void {
    if (s.stopping || s.reconnectTimer !== null) return;
    const delay = Math.min(o.backoffMaxMs, o.backoffBaseMs * 2 ** s.attempts);
    s.attempts += 1;
    s.reconnectDueAt = s.ctx.clock.now().getTime() + delay;
    s.reconnectTimer = timers.setTimeout(() => {
      s.reconnectTimer = null;
      void connect(s);
    }, delay);
  }

  async function connect(s: Session): Promise<void> {
    const provider = s.ctx.providers.bgpStream;
    if (!provider || s.stopping || s.subscription || s.connecting) return;
    s.connecting = true;
    try {
      const sub = await provider.subscribe(s.filter, handlers(s));
      if (s.stopping) {
        await sub.close();
        return;
      }
      s.subscription = sub;
      // Back-off is reset only once the connection proves stable (see handlers), so a server
      // that accepts and then drops the socket is retried with growing delays.
      s.connectedAt = s.ctx.clock.now().getTime();
      await s.state.storage.put(KEY_RUNNING, true);
      await closeGap(s, s.ctx.clock.now().toISOString());
      s.ctx.log.info('bgp: stream connected', { campaignId: s.campaignId, asns: s.filter.asnsInPath.length, ranges: s.filter.prefixes.length });
    } catch (e) {
      await openGap(s, s.ctx.clock.now().toISOString(), `connect failed: ${String(e)}`);
      scheduleReconnect(s);
    } finally {
      s.connecting = false;
    }
  }

  async function startSession(state: DurableState, ctx: ModuleContext, campaignId: string, regions: readonly Region[]): Promise<Session | null> {
    const campaign = await ctx.repos.campaigns.get(campaignId);
    if (!campaign) {
      ctx.log.error('bgp: stream listener armed for an unknown campaign', { campaignId });
      return null;
    }
    const watched = await ctx.repos.watchedPrefixes.list(campaignId, { activeOnly: true });
    const ranges = [...new Set(campaign.publishedRanges.map((r) => r.prefix))];
    // Watched prefixes outside every published range (found by the origin scan) are subscribed too.
    for (const w of watched) if (!ranges.some((r) => within(w.prefix, r))) ranges.push(w.prefix);
    const s: Session = {
      campaignId,
      ctx,
      state,
      filter: { asnsInPath: [...new Set(regions.filter((r) => r.enabled).map((r) => r.asn))].sort((a, b) => a - b), prefixes: ranges.sort() },
      lookup: regionLookup(watched),
      subscription: null,
      connecting: false,
      stopping: false,
      attempts: 0,
      connectedAt: null,
      reconnectTimer: null,
      reconnectDueAt: 0,
      flushTimer: null,
      buffer: [],
      recent: new Set(),
      unsent: [],
      gapId: null,
      gapChain: Promise.resolve(),
      flushChain: Promise.resolve(),
    };
    // Adopt an open gap (left by a dropped or restarted listener) so reconnecting closes it.
    const open = await ctx.repos.coverageGaps.openGap('stream');
    if (open) s.gapId = open.id;
    else if (await state.storage.get<boolean>(KEY_RUNNING)) {
      const since = (await state.storage.get<string>(KEY_ACTIVITY)) ?? ctx.clock.now().toISOString();
      await openGap(s, since, 'listener restarted');
    }
    sessions.set(state.id, s);
    return s;
  }

  async function stopSession(s: Session, state: DurableState, at: string): Promise<void> {
    s.stopping = true;
    if (s.reconnectTimer !== null) timers.clearTimeout(s.reconnectTimer);
    s.reconnectTimer = null;
    const sub = s.subscription;
    s.subscription = null;
    if (sub) await sub.close();
    await flush(s, Number.POSITIVE_INFINITY);
    // The window is over; an outage that lasted until now ends here.
    await closeGap(s, at);
    await state.storage.put(KEY_RUNNING, false);
    sessions.delete(state.id);
    s.ctx.log.info('bgp: stream listener stopped', { campaignId: s.campaignId, at });
  }

  async function evaluate(state: DurableState, ctx: ModuleContext): Promise<ListenerStatus> {
    const campaignId = (await state.storage.get<string>(KEY_CAMPAIGN)) ?? null;
    if (!campaignId) return status(state, null, false);
    const now = ctx.clock.now();
    const [settings, regions] = await Promise.all([ctx.settings.all(), ctx.repos.regions.listByCampaign(campaignId)]);
    let s = sessions.get(state.id) ?? null;

    if (shouldListen(regions, now, settings)) {
      if (!ctx.providers.bgpStream) {
        ctx.log.warn('bgp: window open but no stream provider configured', { campaignId });
      } else {
        if (s) s.ctx = ctx;
        else s = await startSession(state, ctx, campaignId, regions);
        if (s && !s.subscription && !s.connecting) {
          // The watchdog takes over a reconnect that is overdue (its timer did not fire).
          if (s.reconnectTimer !== null && now.getTime() > s.reconnectDueAt + o.watchdogMs) {
            timers.clearTimeout(s.reconnectTimer);
            s.reconnectTimer = null;
          }
          if (s.reconnectTimer === null) await connect(s);
        }
        if (s) await flush(s);
        // Heartbeat: a restart gap starts at the last time the listener was known alive and
        // connected, not at the last write (a quiet feed can go hours without one).
        if (s?.subscription) await state.storage.put(KEY_ACTIVITY, now.toISOString());
      }
      await state.storage.setAlarm(now.getTime() + o.watchdogMs);
      return status(state, campaignId, true);
    }

    if (s) await stopSession(s, state, now.toISOString());
    else if (await state.storage.get<boolean>(KEY_RUNNING)) {
      const open = await ctx.repos.coverageGaps.openGap('stream');
      if (open) await ctx.repos.coverageGaps.close(open.id, now.toISOString());
      await state.storage.put(KEY_RUNNING, false);
    }
    const next = nextListenStart(regions, now, settings);
    if (next) await state.storage.setAlarm(next);
    else await state.storage.deleteAlarm();
    return status(state, campaignId, false);
  }

  async function status(state: DurableState, campaignId: string | null, listening: boolean): Promise<ListenerStatus> {
    const s = sessions.get(state.id);
    const alarm = await state.storage.getAlarm();
    return {
      campaignId,
      listening,
      connected: !!s?.subscription,
      buffered: s?.buffer.length ?? 0,
      nextAlarm: alarm === null ? null : new Date(alarm).toISOString(),
      openGap: !!s?.gapId,
    };
  }

  return {
    async fetch(request, state, ctx) {
      const path = new URL(request.url).pathname.replace(/\/+$/, '');
      if (request.method === 'POST' && path.endsWith('/arm')) {
        let campaignId: unknown;
        try {
          campaignId = ((await request.json()) as { campaignId?: unknown }).campaignId;
        } catch {
          campaignId = undefined;
        }
        if (typeof campaignId !== 'string' || campaignId === '') return json(400, { error: { code: 'bad_request', message: 'campaignId required' } });
        const stored = await state.storage.get<string>(KEY_CAMPAIGN);
        if (stored && stored !== campaignId) return json(409, { error: { code: 'conflict', message: 'listener belongs to another campaign' } });
        if (!stored) await state.storage.put(KEY_CAMPAIGN, campaignId);
        return json(200, await exclusive(state.id, () => evaluate(state, ctx)));
      }
      if (request.method === 'GET' && path.endsWith('/status')) {
        const campaignId = (await state.storage.get<string>(KEY_CAMPAIGN)) ?? null;
        return json(200, await status(state, campaignId, sessions.has(state.id)));
      }
      return json(404, { error: { code: 'not_found', message: 'no such route' } });
    },

    async alarm(state, ctx) {
      await exclusive(state.id, () => evaluate(state, ctx));
    },

    session(id) {
      const s = sessions.get(id);
      return s ? { buffered: s.buffer.length, connected: !!s.subscription, gapId: s.gapId } : null;
    },

    async settle(id) {
      const s = sessions.get(id);
      if (!s) return;
      for (let i = 0; i < 5; i++) {
        await s.gapChain;
        await s.flushChain;
      }
    },
  };
}
