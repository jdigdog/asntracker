import {
  BGP_EVENT_TYPES,
  IMPACT_EVENT_TYPES,
  MAX_PAGE_SIZE,
  makeMessage,
  type BgpState,
  type Event,
  type EventDraft,
  type EventFilter,
  type Incident,
  type IncidentSummary,
  type ModuleContext,
  type Page,
  type PageRequest,
  type Region,
  type Sample,
  type Settings,
  type TimeRange,
} from '@routemon/contracts';
import { closedMessageId, eventId, incidentIdFor, openedMessageId, type EventSubject } from './ids';
import { regionsOf, sourcesOf } from './memo';
import { buildSummary, chooseAnchor, compareEvents, incidentSpan } from './summary';
import { DISTANT_FUTURE, DISTANT_PAST, MINUTE_MS, atOrBefore, lowerBound, ms, strictlyAfterSecond, strictlyBefore, upperBound } from './time';

type IncidentSettings = Pick<Settings, 'detect.incident.group_minutes' | 'detect.incident.close_quiet_minutes' | 'cadence.window.margin_minutes'>;

/** Reads every page of a paginated list. */
export async function allPages<T>(list: (page: PageRequest) => Promise<Page<T>>): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ cursor, limit: MAX_PAGE_SIZE });
    out.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

const listEvents = (ctx: ModuleContext, filter: EventFilter) => allPages((p) => ctx.repos.events.list(filter, p));

/**
 * Writes the drafts as events (idempotent on the deterministic id) and groups new ones into
 * incidents. An event that already exists but has no incident (a crash between the two writes)
 * is grouped again, so redelivery repairs it.
 */
export async function recordEvents(
  ctx: ModuleContext,
  drafts: readonly EventDraft[],
  campaignId: string,
  subject: EventSubject,
  settings: IncidentSettings,
): Promise<Event[]> {
  const detectedAt = ctx.clock.now().toISOString();
  const toGroup: Event[] = [];
  for (const d of drafts) {
    const event: Event = { ...d, id: eventId(d, subject), campaignId, detectedAt, incidentId: null };
    const res = await ctx.repos.events.insertIfAbsent(event);
    if (res.created) toGroup.push(event);
    else {
      const existing = await ctx.repos.events.get(event.id);
      if (existing && existing.incidentId === null) toGroup.push(existing);
    }
  }
  const byRegion = new Map<string, Event[]>();
  for (const e of toGroup) if (e.regionId !== null) byRegion.set(e.regionId, [...(byRegion.get(e.regionId) ?? []), e]);
  for (const [regionId, events] of byRegion) await groupIntoIncident(ctx, regionId, events, settings);
  return toGroup;
}

/**
 * Events of one region join the open incident when one of its events lies within
 * detect.incident.group_minutes of them; otherwise they open a new incident named after the
 * first of them. The anchor moves to a BGP event when one joins.
 */
async function groupIntoIncident(ctx: ModuleContext, regionId: string, events: Event[], settings: IncidentSettings): Promise<void> {
  const sorted = [...events].sort(compareEvents);
  const gap = settings['detect.incident.group_minutes'] * MINUTE_MS;
  const ours = new Set(sorted.map((e) => e.id));
  const firstMs = ms(sorted[0]!.occurredAt);
  const lastMs = ms(sorted[sorted.length - 1]!.occurredAt);

  const open = await ctx.repos.incidents.findOpen(regionId);
  let joined: Incident | null = null;
  if (open) {
    const near = await ctx.repos.events.list(
      { incidentId: open.id, range: { from: lowerBound(firstMs - gap), to: upperBound(lastMs + gap) } },
      { limit: 1 },
    );
    if (near.items.some((e) => !ours.has(e.id))) joined = open;
  }

  if (joined) {
    await ctx.repos.events.assignIncident([...ours], joined.id);
    const candidate = chooseAnchor(sorted);
    // A data-plane event can only take over the anchor when it predates the incident (late
    // delivery); a BGP event can take it over from a data-plane anchor or a later BGP event.
    const mayImprove =
      candidate !== null && ((BGP_EVENT_TYPES as readonly string[]).includes(candidate.type) || ms(candidate.occurredAt) < ms(joined.openedAt));
    if (candidate && mayImprove && candidate.id !== joined.anchorEventId) {
      const current = joined.anchorEventId ? await ctx.repos.events.get(joined.anchorEventId) : null;
      const best = current ? chooseAnchor([current, candidate]) : candidate;
      if (best && best.id !== joined.anchorEventId) await ctx.repos.incidents.setAnchor(joined.id, best.id);
    }
    return;
  }

  const founding = sorted[0]!;
  const anchor = chooseAnchor(sorted)!;
  const incidentId = incidentIdFor(founding.id);
  await ctx.repos.incidents.open({ id: incidentId, campaignId: founding.campaignId, regionId, openedAt: founding.occurredAt, anchorEventId: anchor.id });
  // Sent before the events are assigned: if the send fails, the events stay unassigned and the
  // redelivery regroups them and sends again. Consumers de-duplicate on the message id.
  await ctx.bus.send(
    makeMessage('incident.opened', {
      id: openedMessageId(incidentId),
      emittedAt: ctx.clock.now().toISOString(),
      campaignId: founding.campaignId,
      incidentId,
      regionId,
      anchorEventId: anchor.id,
    }),
  );
  await ctx.repos.events.assignIncident([...ours], incidentId);
}

/* ---------- closing ---------- */

/** Closes every open incident that has been quiet for detect.incident.close_quiet_minutes. */
export async function closeQuietIncidents(ctx: ModuleContext, at: Date, settings: IncidentSettings): Promise<string[]> {
  const quiet = settings['detect.incident.close_quiet_minutes'] * MINUTE_MS;
  const closed: string[] = [];
  for (const campaign of await ctx.repos.campaigns.list()) {
    for (const incident of await ctx.repos.incidents.listOpen(campaign.id)) {
      // One incident that fails to close must not hold back the others.
      try {
        if (await closeIfQuiet(ctx, incident, at, quiet, settings)) closed.push(incident.id);
      } catch (e) {
        ctx.log.error('detector: closing incident failed', { incidentId: incident.id, error: String(e) });
      }
    }
  }
  return closed;
}

/** Closes one incident when it has been quiet long enough. True when it was closed. */
async function closeIfQuiet(ctx: ModuleContext, incident: Incident, at: Date, quiet: number, settings: IncidentSettings): Promise<boolean> {
  // Any event later than (now - quiet) keeps the incident open.
  const recent = await ctx.repos.events.list(
    { incidentId: incident.id, range: { from: strictlyAfterSecond(at.getTime() - quiet), to: DISTANT_FUTURE } },
    { limit: 1 },
  );
  if (recent.items.length > 0) return false;
  const summary = await summarize(ctx, incident, settings);
  if (!summary) return false;
  // Message first: if the close write fails, the next tick sends the same message id again.
  await ctx.bus.send(
    makeMessage('incident.closed', {
      id: closedMessageId(incident.id),
      emittedAt: ctx.clock.now().toISOString(),
      campaignId: incident.campaignId,
      incidentId: incident.id,
      regionId: incident.regionId,
      summary,
    }),
  );
  if (summary.anchorEventId && summary.anchorEventId !== incident.anchorEventId) await ctx.repos.incidents.setAnchor(incident.id, summary.anchorEventId);
  await ctx.repos.incidents.close(incident.id, summary.closedAt, summary);
  return true;
}

/** Loads every fact the summary needs. Null when the incident has no events or no region. */
export async function summarize(ctx: ModuleContext, incident: Incident, settings: IncidentSettings): Promise<IncidentSummary | null> {
  const events = await listEvents(ctx, { incidentId: incident.id });
  if (events.length === 0) {
    ctx.log.warn('detector: open incident without events', { incidentId: incident.id });
    return null;
  }
  const region = (await regionsOf(ctx, incident.campaignId)).find((r) => r.id === incident.regionId) ?? (await ctx.repos.regions.get(incident.regionId));
  if (!region) {
    ctx.log.warn('detector: incident region missing', { incidentId: incident.id, regionId: incident.regionId });
    return null;
  }
  const span = incidentSpan(events, settings);

  const watched = await ctx.repos.watchedPrefixes.list(incident.campaignId, { activeOnly: true });
  const prefixes = [...new Set([...watched.filter((w) => w.regionId === region.id).map((w) => w.prefix), ...events.flatMap((e) => (e.prefix ? [e.prefix] : []))])].sort();

  const statesBefore: BgpState[] = [];
  const statesAfter: BgpState[] = [];
  for (const prefix of prefixes) {
    const before = await ctx.repos.bgpStates.latest(prefix, strictlyBefore(span.openedMs));
    const after = await ctx.repos.bgpStates.latest(prefix, atOrBefore(span.closedMs));
    if (before) statesBefore.push(before);
    if (after) statesAfter.push(after);
  }

  const campaignAsnFirstSeenAt = await firstSeen(ctx, region, span.openedMs, span.closedMs, settings);

  const impact = events.filter((e) => e.sourceId !== null && (IMPACT_EVENT_TYPES as readonly string[]).includes(e.type));
  let samples: Sample[] = [];
  if (impact.length > 0) {
    const pairs = new Set(impact.map((e) => `${e.sourceId}|${e.targetId}`));
    const from = Math.min(...impact.map((e) => ms(e.occurredAt)));
    const range: TimeRange = { from: lowerBound(from), to: upperBound(span.closedMs) };
    samples = (await allPages((p) => ctx.repos.samples.listForRegion(region.id, range, p))).filter((s) => pairs.has(`${s.sourceId}|${s.targetId}`));
  }

  return buildSummary(
    {
      incident,
      region,
      events,
      prefixes,
      statesBefore,
      statesAfter,
      campaignAsnFirstSeenAt,
      sources: await sourcesOf(ctx, incident.campaignId),
      samples,
    },
    settings,
  );
}

const hasAsn = (s: BgpState, asn: number) => s.campaignAsnsSeen.includes(asn) || s.origins.some((o) => o.asn === asn);

/**
 * First time the region ASN was seen for the region's prefixes, up to closedAt.
 * - The earliest ORIGIN_CHANGE event that records the region ASN appearing (cheap: these are
 *   few).
 * - Without one (the ASN was already present at the first poll, or the rule is inactive):
 *   the first state with the ASN from the start of window watch (or the incident, if earlier).
 */
async function firstSeen(ctx: ModuleContext, region: Region, openedMs: number, closedMs: number, settings: IncidentSettings): Promise<string | null> {
  const changes = await listEvents(ctx, { regionId: region.id, types: ['ORIGIN_CHANGE'], range: { from: DISTANT_PAST, to: upperBound(closedMs) } });
  const hit = changes.sort(compareEvents).find((e) => {
    const appeared = e.detail['campaignAsnsAppeared'];
    return Array.isArray(appeared) && appeared.includes(region.asn);
  });
  if (hit) return hit.occurredAt;
  const watchStart = ms(region.windowStart) - settings['cadence.window.margin_minutes'] * MINUTE_MS;
  const range: TimeRange = { from: lowerBound(Math.min(openedMs, watchStart)), to: upperBound(closedMs) };
  let cursor: string | undefined;
  do {
    const page = await ctx.repos.bgpStates.listForRegion(region.id, range, { cursor, limit: MAX_PAGE_SIZE });
    const found = page.items.find((s) => hasAsn(s, region.asn));
    if (found) return found.polledAt;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return null;
}
