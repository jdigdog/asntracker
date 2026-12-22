import {
  ReportDraft,
  reportDraftKey,
  type AffectedSource,
  type CoverageGap,
  type EventType,
  type Incident,
  type IncidentSummary,
  type ModuleContext,
  type NarrativeStatus,
  type Page,
  type PageRequest,
  type Region,
  type Settings,
} from '@routemon/contracts';
import { asn, list, num, utcDateTime, utcSpan, utcTime } from './format';
import { templateNarrative } from './template';

/**
 * Post-window report draft. When a region's settle period has ended and every incident of its
 * window is closed, the report data (BGP flip times, incidents, impact by source, coverage gaps)
 * is collected once and a one-page draft is written: summary, timeline, impact by source and
 * open questions. If an incident is still open ai.report.wait_hours after the settle end, the
 * draft is written anyway with complete: false. Regions whose settle period ended more than
 * ai.report.check_days ago are no longer checked.
 *
 * The draft (contracts ReportDraft) is written to the raw store at reportDraftKey. It stays
 * `draft` until a person approves it through the admin module; the api module serves it.
 * The markdown carries no approval status: readers show the status fields.
 *
 * Every sentence is built from the report data by template (the narrator interface takes only
 * incident summaries); incident lines reuse the stored, grounded incident narratives. The draft
 * keeps its input data next to the text for traceability.
 */

export const REPORT_TEMPLATE_VERSION = 'report-v1';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Read bounds. Past them the report says it is truncated instead of reading on. */
const PAGE = 500;
const STATE_PAGES = 40;
const INCIDENT_PAGES = 10;

export interface ReportPrefix {
  prefix: string;
  /** First poll with the region ASN in an AS_PATH. */
  flipAt: string | null;
  /** First poll where the region ASN held all peers. */
  fullVisibilityAt: string | null;
}

export interface ReportIncident {
  id: string;
  status: Incident['status'];
  openedAt: string;
  closedAt: string | null;
  narrative: string | null;
  narrativeStatus: NarrativeStatus;
  summary: IncidentSummary | null;
}

export interface ReportData {
  campaignId: string;
  region: { id: string; name: string; asn: number };
  window: { start: string; end: string };
  /** Window minus margin to the end of the settle period. */
  range: { from: string; to: string };
  prefixes: ReportPrefix[];
  incidents: ReportIncident[];
  impactBySource: AffectedSource[];
  coverageGaps: CoverageGap[];
  truncated: { bgpStates: boolean; incidents: boolean };
}

export interface TimelineEntry {
  at: string;
  text: string;
}

/** The contract draft, with the module's typed report data as its input. */
export type AiReportDraft = Omit<ReportDraft, 'input'> & { input: ReportData };

export function reportRange(region: Pick<Region, 'windowStart' | 'windowEnd'>, settings: Pick<Settings, 'cadence.window.margin_minutes' | 'cadence.settle.hours'>) {
  const from = Date.parse(region.windowStart) - settings['cadence.window.margin_minutes'] * MINUTE;
  const to = Date.parse(region.windowEnd) + settings['cadence.settle.hours'] * HOUR;
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), settleEndMs: to };
}

/** Raw-store key of a region's draft; one per region and window. */
export const reportKey = (region: Pick<Region, 'id' | 'windowEnd'>) => reportDraftKey(region.id, region.windowEnd);

async function readPages<T>(maxPages: number, fetchPage: (p: PageRequest) => Promise<Page<T>>): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await fetchPage(cursor ? { cursor, limit: PAGE } : { limit: PAGE });
    items.push(...page.items);
    if (!page.nextCursor) return { items, truncated: false };
    cursor = page.nextCursor;
  }
  return { items, truncated: true };
}

const earlier = (a: string | null, b: string) => (a === null || Date.parse(b) < Date.parse(a) ? b : a);

export async function buildReportData(ctx: ModuleContext, region: Region, settings: Settings): Promise<ReportData> {
  const { from, to } = reportRange(region, settings);
  const range = { from, to };
  const [watched, states, incidents, gaps] = await Promise.all([
    ctx.repos.watchedPrefixes.list(region.campaignId),
    readPages(STATE_PAGES, (p) => ctx.repos.bgpStates.listForRegion(region.id, range, p)),
    readPages(INCIDENT_PAGES, (p) => ctx.repos.incidents.list({ regionId: region.id, range }, p)),
    ctx.repos.coverageGaps.listForRange(range),
  ]);

  const prefixes = new Map<string, ReportPrefix>();
  for (const w of watched) if (w.regionId === region.id) prefixes.set(w.prefix, { prefix: w.prefix, flipAt: null, fullVisibilityAt: null });
  for (const s of states.items) {
    const entry = prefixes.get(s.prefix) ?? { prefix: s.prefix, flipAt: null, fullVisibilityAt: null };
    prefixes.set(s.prefix, entry);
    if (s.campaignAsnsSeen.includes(region.asn)) entry.flipAt = earlier(entry.flipAt, s.polledAt);
    const share = s.origins.filter((o) => o.asn === region.asn).reduce((sum, o) => sum + o.peerShare, 0);
    if (share >= 1) entry.fullVisibilityAt = earlier(entry.fullVisibilityAt, s.polledAt);
  }

  const ordered = [...incidents.items].sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt) || a.id.localeCompare(b.id));
  const impact = new Map<string, AffectedSource>();
  for (const inc of ordered) {
    for (const a of inc.summary?.sourcesAffected ?? []) {
      const prev = impact.get(a.sourceId);
      if (!prev) {
        impact.set(a.sourceId, { ...a, eventTypes: [...a.eventTypes] });
        continue;
      }
      prev.eventTypes = [...new Set<EventType>([...prev.eventTypes, ...a.eventTypes])];
      prev.peakLossPct = prev.peakLossPct === null ? a.peakLossPct : a.peakLossPct === null ? prev.peakLossPct : Math.max(prev.peakLossPct, a.peakLossPct);
      prev.durationMinutes += a.durationMinutes;
    }
  }

  return {
    campaignId: region.campaignId,
    region: { id: region.id, name: region.name, asn: region.asn },
    window: { start: region.windowStart, end: region.windowEnd },
    range,
    prefixes: [...prefixes.values()].sort((a, b) => a.prefix.localeCompare(b.prefix)),
    incidents: ordered.map((i) => ({
      id: i.id,
      status: i.status,
      openedAt: i.openedAt,
      closedAt: i.closedAt,
      narrative: i.narrative,
      narrativeStatus: i.narrativeStatus,
      summary: i.summary,
    })),
    impactBySource: [...impact.values()].sort((a, b) => a.metro.localeCompare(b.metro) || a.sourceId.localeCompare(b.sourceId)),
    coverageGaps: [...gaps].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)),
    truncated: { bgpStates: states.truncated, incidents: incidents.truncated },
  };
}

const IMPACT_TYPES: readonly EventType[] = ['LOSS', 'LATENCY', 'UNREACHABLE'];
const hasImpact = (a: AffectedSource) => a.eventTypes.some((t) => IMPACT_TYPES.includes(t));

/** The narrative a report shows for an incident: the stored one, else the template. */
function incidentText(i: ReportIncident): string {
  if (i.narrative && (i.narrativeStatus === 'generated' || i.narrativeStatus === 'template')) return i.narrative;
  if (i.summary) return templateNarrative(i.summary);
  return 'Incident opened; no summary is stored.';
}

function summaryText(d: ReportData): string {
  const s: string[] = [];
  s.push(`The migration window for ${d.region.name} (${asn(d.region.asn)}) ran from ${utcSpan(d.window.start, d.window.end)}.`);

  const flipped = d.prefixes.filter((p) => p.flipAt !== null).sort((a, b) => Date.parse(a.flipAt!) - Date.parse(b.flipAt!));
  if (d.prefixes.length === 0) s.push('No watched prefixes are assigned to the region.');
  else if (flipped.length === 0) s.push(`The region ASN was not seen in an AS_PATH for any of the ${num(d.prefixes.length)} watched prefixes.`);
  else {
    const first = flipped[0]!;
    const of = (n: number) => (n === d.prefixes.length ? (n === 1 ? 'the watched prefix' : `all ${num(n)} watched prefixes`) : `${num(n)} of ${num(d.prefixes.length)} watched prefixes`);
    s.push(`The region ASN was first seen in an AS_PATH at ${utcDateTime(first.flipAt!)} for ${first.prefix}, and for ${of(flipped.length)} by the end of the settle period.`);
    const full = d.prefixes.filter((p) => p.fullVisibilityAt !== null).length;
    const fullText = full === 0 ? 'None of the watched prefixes' : of(full).replace(/^the/, 'The').replace(/^all/, 'All');
    s.push(`${fullText} reached full peer visibility for the region ASN.`);
  }

  const withImpact = d.incidents.filter((i) => i.summary?.impactObserved).length;
  if (d.incidents.length === 0) s.push('No incidents were recorded.');
  else s.push(`${num(d.incidents.length)} incident${d.incidents.length === 1 ? ' was' : 's were'} recorded, ${num(withImpact)} with data-plane impact.`);

  const impacted = d.impactBySource.filter(hasImpact);
  if (impacted.length === 0) s.push('No impact observed.');
  else s.push(`Impact was observed from ${list(impacted.map((a) => a.metro), 5, 'other sources')}.`);
  return s.join(' ');
}

function timeline(d: ReportData, settleEnd: string): TimelineEntry[] {
  const out: (TimelineEntry & { order: number })[] = [];
  const add = (at: string, text: string, order: number) => out.push({ at, text, order });
  add(d.window.start, 'Window opened.', 0);
  for (const p of d.prefixes) {
    if (p.flipAt) add(p.flipAt, `Region ASN first seen in an AS_PATH for ${p.prefix}.`, 1);
    if (p.fullVisibilityAt) add(p.fullVisibilityAt, `${p.prefix} reached full peer visibility for ${asn(d.region.asn)}.`, 2);
  }
  for (const i of d.incidents) {
    add(i.openedAt, `Incident opened. ${incidentText(i)}`, 3);
    if (i.closedAt) add(i.closedAt, i.summary ? `Incident closed after ${num(i.summary.durationMinutes)} minutes.` : 'Incident closed.', 4);
  }
  for (const g of d.coverageGaps) {
    add(g.startedAt, `Coverage gap in the ${g.feed} feed began (${g.reason}).`, 5);
    if (g.endedAt) add(g.endedAt, `Coverage gap in the ${g.feed} feed ended.`, 6);
  }
  add(d.window.end, 'Window closed.', 7);
  add(settleEnd, 'Settle period ended.', 8);
  return out
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.order - b.order)
    .map(({ at, text }) => ({ at, text }));
}

function openQuestions(d: ReportData): string[] {
  const q: string[] = [];
  for (const p of d.prefixes) {
    if (p.flipAt === null) q.push(`${p.prefix}: the region ASN was never seen in an AS_PATH. Was this prefix part of the window?`);
    else if (p.fullVisibilityAt === null) q.push(`${p.prefix}: the region ASN never held all peers. Is a partial announcement expected?`);
  }
  for (const a of d.impactBySource.filter(hasImpact)) {
    const types = a.eventTypes.filter((t) => IMPACT_TYPES.includes(t)).join(', ');
    q.push(`${a.metro}: ${types} was observed. Was it caused by the migration or by the source network?`);
  }
  for (const i of d.incidents) {
    if (i.status !== 'closed') q.push(`The incident opened at ${utcDateTime(i.openedAt)} is still open.`);
    else if (i.narrativeStatus === 'template') q.push(`The incident at ${utcDateTime(i.openedAt)} has a template narrative: the model text failed the grounding check. Review the wording.`);
    else if (i.narrativeStatus !== 'generated') q.push(`The incident at ${utcDateTime(i.openedAt)} has no narrative. Write one if needed.`);
  }
  for (const g of d.coverageGaps) {
    const span = g.endedAt ? `from ${utcDateTime(g.startedAt)} to ${utcTime(g.endedAt)}` : `from ${utcDateTime(g.startedAt)}, still open`;
    q.push(`The ${g.feed} feed had no data ${span} (${g.reason}). Could a change have been missed?`);
  }
  if (d.truncated.bgpStates) q.push('BGP state reads hit their bound, so flip times may be late. Check the region timeline.');
  if (d.truncated.incidents) q.push('Incident reads hit their bound, so some incidents may be missing.');
  if (d.incidents.length === 0) q.push('No incidents were recorded. Did the probes cover the window?');
  return q;
}

/**
 * Plain text as inert markdown: HTML and markdown control characters are escaped, so a name
 * from seed data or D1 ("<b>", "*", "[x](y)") renders as written.
 */
export function mdText(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]#|~]/g, (c) => `\\${c}`)
    .replace(/^(\d+)([.)])/, (_m, digits: string, mark: string) => `${digits}\\${mark}`)
    .replace(/^([-+=])/, '\\$1');
}

/** The draft as one page of markdown. Every piece of draft text is escaped. */
export function renderMarkdown(draft: Omit<AiReportDraft, 'markdown'>): string {
  const d = draft.input;
  const lines: string[] = [];
  lines.push(`# Post-window report: ${mdText(d.region.name)} (${asn(d.region.asn)})`);
  lines.push('');
  lines.push(mdText(`Generated ${utcDateTime(draft.generatedAt)} from template ${draft.templateVersion}.${draft.complete ? '' : ' Data incomplete: see the open questions.'}`));
  lines.push('', '## Summary', '', mdText(draft.sections.summary), '', '## Timeline (UTC)', '', '| Time | Event |', '| --- | --- |');
  for (const e of draft.sections.timeline) lines.push(`| ${utcDateTime(e.at)} | ${mdText(e.text)} |`);
  lines.push('', '## Impact by source', '');
  if (draft.sections.impactBySource.length === 0) lines.push('No source was affected.');
  else {
    lines.push('| Source | Events | Peak loss % | Minutes |', '| --- | --- | --- | --- |');
    for (const a of draft.sections.impactBySource) {
      lines.push(`| ${mdText(a.metro)} | ${mdText(a.eventTypes.join(', '))} | ${a.peakLossPct === null ? 'n/a' : num(a.peakLossPct)} | ${num(a.durationMinutes)} |`);
    }
  }
  lines.push('', '## Open questions', '');
  if (draft.sections.openQuestions.length === 0) lines.push('None.');
  else for (const q of draft.sections.openQuestions) lines.push(`- ${mdText(q)}`);
  return lines.join('\n') + '\n';
}

/**
 * Builds the draft. `openIncident` is true when the region still had an open incident of the
 * window (one the incident reads may not have reached); such a draft is never complete.
 */
export function buildDraft(data: ReportData, generatedAt: string, settleEnd: string, openIncident = false): AiReportDraft {
  const complete =
    Date.parse(generatedAt) >= Date.parse(settleEnd) &&
    !openIncident &&
    !data.truncated.bgpStates &&
    !data.truncated.incidents &&
    data.incidents.every((i) => i.status === 'closed');
  const base: Omit<AiReportDraft, 'markdown'> = {
    kind: 'report',
    version: 1,
    status: 'draft',
    approvedBy: null,
    approvedAt: null,
    regionId: data.region.id,
    campaignId: data.campaignId,
    windowEnd: data.window.end,
    generatedAt,
    templateVersion: REPORT_TEMPLATE_VERSION,
    complete,
    input: data,
    sections: {
      summary: summaryText(data),
      timeline: timeline(data, settleEnd),
      impactBySource: data.impactBySource,
      openQuestions: openQuestions(data),
    },
  };
  return { ...base, markdown: renderMarkdown(base) };
}

/** Writes the draft, checked against the contract schema so readers can parse it. */
async function putDraft(ctx: ModuleContext, region: Pick<Region, 'id' | 'windowEnd'>, draft: AiReportDraft): Promise<void> {
  const checked = ReportDraft.parse(JSON.parse(JSON.stringify(draft)));
  await ctx.raw.put(reportKey(region), JSON.stringify(checked), { regionId: checked.regionId, status: checked.status });
}

/**
 * written: the draft was stored. exists: a draft is already stored. not_due: the settle period
 * is not over. waiting: an incident of the window is open and ai.report.wait_hours have not
 * passed. expired: the settle period ended more than ai.report.check_days ago.
 */
export type DraftResult = 'written' | 'exists' | 'not_due' | 'waiting' | 'expired';

const DAY = 24 * HOUR;

/** Writes the region's draft once its settle period is over and its incidents are closed. */
export async function draftReportIfDue(ctx: ModuleContext, region: Region, settings: Settings, at: Date): Promise<DraftResult> {
  const { settleEndMs } = reportRange(region, settings);
  const now = at.getTime();
  if (now < settleEndMs) return 'not_due';
  if (now > settleEndMs + settings['ai.report.check_days'] * DAY) return 'expired';
  if ((await ctx.raw.get(reportKey(region))) !== null) return 'exists';
  // One indexed row read before the full report data: an incident opened up to the settle end
  // belongs to the window. Later incidents do not hold the draft back.
  const open = await ctx.repos.incidents.findOpen(region.id);
  const openInWindow = open !== null && Date.parse(open.openedAt) <= settleEndMs;
  if (openInWindow && now < settleEndMs + settings['ai.report.wait_hours'] * HOUR) return 'waiting';
  const data = await buildReportData(ctx, region, settings);
  await putDraft(ctx, region, buildDraft(data, at.toISOString(), new Date(settleEndMs).toISOString(), openInWindow));
  return 'written';
}

export async function draftReports(ctx: ModuleContext, at: Date): Promise<Record<string, DraftResult>> {
  const settings = await ctx.settings.all();
  const out: Record<string, DraftResult> = {};
  for (const campaign of await ctx.repos.campaigns.list()) {
    for (const region of await ctx.repos.regions.listByCampaign(campaign.id)) {
      if (!region.enabled) continue;
      try {
        out[region.id] = await draftReportIfDue(ctx, region, settings, at);
        if (out[region.id] === 'written') ctx.log.info('ai: report draft written', { regionId: region.id, key: reportKey(region) });
      } catch (e) {
        ctx.log.error('ai: report draft failed', { regionId: region.id, error: String(e) });
      }
    }
  }
  return out;
}
