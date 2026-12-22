import { makeMessage, type BgpStateInput, type IncidentClosed, type IncidentSummary, type ModuleContext, type Narrator, type Providers } from '@routemon/contracts';
import { loadScenario } from '@routemon/contracts/fixtures';
import { FakeRawStore, NO_PROVIDERS, captureLogger, createTestContext, createTestDb, fixedClock } from '@routemon/contracts/testing';
import { createRepositories, createSettingsReader, loadSeed } from '@routemon/storage';
import { describe, expect, it } from 'vitest';
import { checkGrounding, incidentFacts, incidentRules } from './grounding';
import { module } from './index';
import { NARRATION_PROMPT_VERSION, narrationKey, type NarrationTrace } from './narrate';
import { approveReportDraft, getReportDraft, reportKey, type ReportDraft } from './report';
import { templateNarrative } from './template';
import { CORRUPTED_REPLY, GOOD_REPLIES, ScriptedNarrator, withTestId } from './testing';

/**
 * The module's handlers against the window-basic scenario: narration on incident.closed and the
 * post-window report draft on cron. Scripted narrators only; no model is called.
 */

/* ---------- the window-basic scenario in a test database ---------- */

interface Scenario {
  seed: { campaign: { id: string } };
  watchedPrefixes: { prefix: string; parentRange: string; regionId: string; origin: 'published' | 'discovered' }[];
  bgpStates: BgpStateInput[];
}

const fixtures = loadScenario();
const scenario = fixtures.scenario as unknown as Scenario;
const expectedIncidents = (fixtures.expectedIncidents as unknown as { incidents: { anchorType: string; summary: IncidentSummary }[] }).incidents;
const campaignId = scenario.seed.campaign.id;
const regionId = expectedIncidents[0]!.summary.region.id;
const SEED_AT = '2027-01-07T16:00:00Z';
const summaryOf = (i: number) => withTestId(expectedIncidents[i]!.summary, i);

interface Setup {
  ctx: ModuleContext;
  raw: FakeRawStore;
  log: ReturnType<typeof captureLogger>;
  clock: ReturnType<typeof fixedClock>;
  newContext(): ModuleContext;
}

async function setup(options: { narrator?: Narrator | null; enabled?: boolean; at?: string } = {}): Promise<Setup> {
  const repos = createRepositories(createTestDb());
  await loadSeed(repos, scenario.seed, { now: SEED_AT });
  await repos.settings.set('ai.narrator.enabled', options.enabled ?? true, 'test', SEED_AT);
  await repos.settings.set('ai.narrator.model', 'test-model', 'test', SEED_AT);
  for (const w of scenario.watchedPrefixes) {
    await repos.watchedPrefixes.upsert({ campaignId, prefix: w.prefix, parentRange: w.parentRange, regionId: w.regionId, origin: w.origin, firstSeenAt: SEED_AT, lastSeenAt: SEED_AT, active: true });
  }
  const raw = new FakeRawStore();
  const log = captureLogger();
  const clock = fixedClock(options.at ?? '2027-01-09T18:00:00Z');
  const providers: Providers = { ...NO_PROVIDERS, narrator: options.narrator ?? null };
  // A fresh settings reader per context, like one per invocation.
  const newContext = () => createTestContext({ repos, settings: createSettingsReader(repos.settings), providers, raw, log, clock });
  return { ctx: newContext(), raw, log, clock, newContext };
}

/** The scenario's BGP states, as the poller stored them by the end of the settle period. */
async function storeBgpStates(ctx: ModuleContext): Promise<void> {
  for (const s of scenario.bgpStates) await ctx.repos.bgpStates.insert(s);
}

/** Opens and closes the scenario's incidents as the detector does. */
async function storeIncidents(ctx: ModuleContext, options: { leaveOpen?: number[] } = {}): Promise<IncidentSummary[]> {
  const out: IncidentSummary[] = [];
  for (let i = 0; i < expectedIncidents.length; i++) {
    const summary = summaryOf(i);
    await ctx.repos.incidents.open({ id: summary.incidentId, campaignId, regionId: summary.region.id, openedAt: summary.openedAt, anchorEventId: null });
    if (!options.leaveOpen?.includes(i)) await ctx.repos.incidents.close(summary.incidentId, summary.closedAt, summary);
    out.push(summary);
  }
  return out;
}

const closedMessage = (s: IncidentSummary): IncidentClosed =>
  makeMessage('incident.closed', { id: `incident.closed:${s.incidentId}`, emittedAt: s.closedAt, campaignId, incidentId: s.incidentId, regionId: s.region.id, summary: s });

const deliver = (h: Setup, m: IncidentClosed) => module.handlers!['incident.closed']!(m, h.newContext());

/* ---------- narration ---------- */

async function trace(h: Setup, s: IncidentSummary): Promise<NarrationTrace> {
  return JSON.parse((await h.raw.get(narrationKey(s.incidentId, s.closedAt)))!) as NarrationTrace;
}

/** Narrator that answers each incident with its plausible reply. */
const goodNarrator = () => new ScriptedNarrator((req) => GOOD_REPLIES[expectedIncidents.findIndex((e) => e.summary.openedAt === req.summary.openedAt)]!);

describe('incident narration', () => {
  it('narrates every fixture incident with text that passes the grounding check, and stores the trace', async () => {
    const narrator = goodNarrator();
    const h = await setup({ narrator });
    const summaries = await storeIncidents(h.ctx);
    for (const s of summaries) await deliver(h, closedMessage(s));

    expect(narrator.requests).toHaveLength(summaries.length);
    for (const [i, s] of summaries.entries()) {
      // The narrator saw only the structured summary, under the model from settings.
      expect(narrator.requests[i]).toEqual({ summary: s, promptVersion: NARRATION_PROMPT_VERSION, model: 'test-model' });
      const inc = (await h.ctx.repos.incidents.get(s.incidentId))!;
      expect(inc.narrativeStatus).toBe('generated');
      expect(inc.narrative).toBe(GOOD_REPLIES[i]);
      expect(checkGrounding(inc.narrative!, incidentFacts(s), incidentRules(s)).ok).toBe(true);
      // Traceability: input JSON, model, prompt version and output with the narrative.
      expect(inc.narrativeInput).toEqual(s);
      expect(inc.narrativeModel).toBe('test-model');
      expect(inc.promptVersion).toBe(NARRATION_PROMPT_VERSION);
      // The structured facts are untouched.
      expect(inc.summary).toEqual(s);
      const t = await trace(h, s);
      expect(t).toMatchObject({ kind: 'narration', incidentId: s.incidentId, input: s, model: 'test-model', status: 'generated', narrative: GOOD_REPLIES[i] });
      expect(t.attempts).toEqual([{ text: GOOD_REPLIES[i], model: 'test-model', error: null, problems: [] }]);
    }
    expect(h.log.entries.filter((e) => e.level === 'warn' || e.level === 'error')).toEqual([]);
  });

  it('catches a corrupted reply, retries once and stores the template sentence', async () => {
    const narrator = new ScriptedNarrator(() => CORRUPTED_REPLY);
    const h = await setup({ narrator });
    const [s] = await storeIncidents(h.ctx);
    await deliver(h, closedMessage(s!));

    expect(narrator.requests).toHaveLength(2);
    const inc = (await h.ctx.repos.incidents.get(s!.incidentId))!;
    expect(inc.narrativeStatus).toBe('template');
    expect(inc.narrative).toBe(templateNarrative(s!));
    expect(inc.narrative).not.toContain('64999');
    expect(checkGrounding(inc.narrative!, incidentFacts(s!), incidentRules(s!)).ok).toBe(true);
    expect(inc.narrativeInput).toEqual(s);
    const t = await trace(h, s!);
    expect(t.status).toBe('template');
    expect(t.attempts.map((a) => a.text)).toEqual([CORRUPTED_REPLY, CORRUPTED_REPLY]);
    expect(t.attempts[0]!.problems).toContain('ASN 64999 not in input');
    expect(h.log.entries.find((e) => e.message === 'ai: narration fell back')?.level).toBe('warn');
  });

  it('keeps the retry when it passes', async () => {
    const narrator = new ScriptedNarrator((_req, call) => (call === 1 ? CORRUPTED_REPLY : GOOD_REPLIES[0]!));
    const h = await setup({ narrator });
    const [s] = await storeIncidents(h.ctx);
    await deliver(h, closedMessage(s!));
    const inc = (await h.ctx.repos.incidents.get(s!.incidentId))!;
    expect(narrator.requests).toHaveLength(2);
    expect(inc.narrativeStatus).toBe('generated');
    expect(inc.narrative).toBe(GOOD_REPLIES[0]);
  });

  it('marks the narrative failed and keeps the facts when the provider fails', async () => {
    const narrator = new ScriptedNarrator(() => new Error('model unavailable'));
    const h = await setup({ narrator });
    const [s] = await storeIncidents(h.ctx);
    await expect(deliver(h, closedMessage(s!))).resolves.toBeUndefined();
    const inc = (await h.ctx.repos.incidents.get(s!.incidentId))!;
    expect(narrator.requests).toHaveLength(1);
    expect(inc).toMatchObject({ status: 'closed', summary: s, narrative: null, narrativeStatus: 'failed', narrativeInput: s, narrativeModel: 'test-model' });
    expect((await trace(h, s!)).attempts[0]!.error).toMatch(/model unavailable/);

    // A redelivery tries again.
    await deliver(h, closedMessage(s!));
    expect(narrator.requests).toHaveLength(2);
  });

  it('uses the template when the retry fails after a rejected reply', async () => {
    const narrator = new ScriptedNarrator((_req, call) => (call === 1 ? CORRUPTED_REPLY : new Error('model unavailable')));
    const h = await setup({ narrator });
    const [s] = await storeIncidents(h.ctx);
    await deliver(h, closedMessage(s!));
    expect((await h.ctx.repos.incidents.get(s!.incidentId))!.narrativeStatus).toBe('template');
  });

  it('is idempotent on a repeated delivery of the same summary', async () => {
    const narrator = goodNarrator();
    const h = await setup({ narrator });
    const [s] = await storeIncidents(h.ctx);
    await deliver(h, closedMessage(s!));
    await deliver(h, closedMessage(s!));
    expect(narrator.requests).toHaveLength(1);
  });

  it('does nothing when narration is disabled in settings', async () => {
    const narrator = goodNarrator();
    const h = await setup({ narrator, enabled: false });
    const [s] = await storeIncidents(h.ctx);
    await deliver(h, closedMessage(s!));
    expect(narrator.requests).toHaveLength(0);
    const inc = (await h.ctx.repos.incidents.get(s!.incidentId))!;
    expect(inc).toMatchObject({ status: 'closed', summary: s, narrative: null, narrativeStatus: 'none', narrativeInput: null });
    expect(h.raw.objects.size).toBe(0);
  });

  it('does nothing when no narrator is configured', async () => {
    const h = await setup({ narrator: null });
    const [s] = await storeIncidents(h.ctx);
    await deliver(h, closedMessage(s!));
    expect((await h.ctx.repos.incidents.get(s!.incidentId))!.narrativeStatus).toBe('none');
    expect(h.log.entries.filter((e) => e.level === 'warn' || e.level === 'error')).toEqual([]);
  });

  it('skips an unknown incident with a warning', async () => {
    const narrator = goodNarrator();
    const h = await setup({ narrator });
    const s = { ...expectedIncidents[0]!.summary, incidentId: 'inc:missing' };
    await deliver(h, closedMessage(s));
    expect(narrator.requests).toHaveLength(0);
    expect(h.log.entries.some((e) => e.level === 'warn' && e.message === 'ai: closed incident not found')).toBe(true);
  });
});

/* ---------- report draft ---------- */

/** Window end 2027-01-09T19:00Z plus the scenario's 24 settle hours. */
const SETTLE_END = '2027-01-10T19:00:00Z';

async function scenarioSetup(options: { narrate?: boolean; leaveOpen?: number[] } = {}) {
  const narrator = options.narrate === false ? null : new ScriptedNarrator((req) => (req.summary.openedAt.startsWith('2027-01-09T17:03') ? GOOD_REPLIES[0]! : GOOD_REPLIES[1]!));
  const h = await setup({ narrator, at: SETTLE_END });
  await storeBgpStates(h.ctx);
  const summaries = await storeIncidents(h.ctx, { leaveOpen: options.leaveOpen ?? [] });
  for (const [i, s] of summaries.entries()) if (!options.leaveOpen?.includes(i)) await deliver(h, closedMessage(s));
  return { h, summaries };
}

async function draftOf(h: Setup): Promise<ReportDraft | null> {
  const region = (await h.ctx.repos.regions.get(regionId))!;
  return getReportDraft(h.ctx, region);
}

const cron = (h: Setup, at: string) => {
  h.clock.set(at);
  return module.onCron!(h.newContext(), new Date(at));
};

describe('post-window report draft', () => {
  it('waits for the end of the settle period', async () => {
    const { h } = await scenarioSetup();
    await cron(h, '2027-01-10T18:59:00Z');
    expect(await draftOf(h)).toBeNull();
  });

  it('writes a complete draft for the synthetic window scenario when the settle period ends', async () => {
    const { h, summaries } = await scenarioSetup();
    await cron(h, SETTLE_END);
    const d = (await draftOf(h))!;
    expect(d).not.toBeNull();
    expect(d).toMatchObject({ kind: 'report', status: 'draft', approvedBy: null, approvedAt: null, regionId, campaignId, generatedAt: '2027-01-10T19:00:00.000Z', complete: true });

    // Report data: BGP flip times and the incidents.
    expect(d.input.prefixes).toEqual([{ prefix: '192.0.2.0/24', flipAt: '2027-01-09T17:03:00Z', fullVisibilityAt: expect.any(String) }]);
    expect(d.input.incidents.map((i) => i.id)).toEqual(summaries.map((s) => s.incidentId));
    expect(d.input.truncated).toEqual({ bgpStates: false, incidents: false });

    // Summary.
    expect(d.sections.summary).toContain('Region A (AS64500) ran from 17:00 UTC to 19:00 UTC on 2027-01-09');
    expect(d.sections.summary).toContain('first seen in an AS_PATH at 2027-01-09 17:03 UTC for 192.0.2.0/24');
    expect(d.sections.summary).toContain('2 incidents were recorded, 2 with data-plane impact');
    expect(d.sections.summary).toContain('Impact was observed from Metro A and Metro C.');

    // Timeline: in time order, with the flip, the grounded incident narratives and the closes.
    const times = d.sections.timeline.map((e) => Date.parse(e.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    const texts = d.sections.timeline.map((e) => e.text);
    expect(texts[0]).toBe('Window opened.');
    expect(texts).toContain('Region ASN first seen in an AS_PATH for 192.0.2.0/24.');
    expect(texts).toContain(`Incident opened. ${GOOD_REPLIES[0]}`);
    expect(texts).toContain(`Incident opened. ${GOOD_REPLIES[1]}`);
    expect(texts).toContain('Incident closed after 13.5 minutes.');
    expect(texts.at(-1)).toBe('Settle period ended.');

    // Impact by source, merged over incidents.
    expect(d.sections.impactBySource.map((a) => [a.metro, a.eventTypes, a.peakLossPct, a.durationMinutes])).toEqual([
      ['Metro A', ['AS_PATH_SHIFT', 'LOSS'], 33.3, 4],
      ['Metro B', ['AS_PATH_SHIFT'], 0, 0],
      ['Metro C', ['AS_PATH_SHIFT', 'UNREACHABLE'], 100, 2],
    ]);

    // Open questions for a person.
    expect(d.sections.openQuestions).toEqual([
      'Metro A: LOSS was observed. Was it caused by the migration or by the source network?',
      'Metro C: UNREACHABLE was observed. Was it caused by the migration or by the source network?',
    ]);

    // One page of markdown, marked draft.
    expect(d.markdown).toMatch(/^# Post-window report: Region A \(AS64500\)\n\n\*\*DRAFT, not approved\.\*\*/);
    for (const heading of ['## Summary', '## Timeline (UTC)', '## Impact by source', '## Open questions']) expect(d.markdown).toContain(heading);
    expect(d.markdown.split('\n').length).toBeLessThan(60);

    // Only region A's settle period is over.
    expect([...h.raw.objects.keys()].filter((k) => k.startsWith('report/'))).toEqual([reportKey((await h.ctx.repos.regions.get(regionId))!)]);
  });

  it('writes the draft once', async () => {
    const { h } = await scenarioSetup();
    await cron(h, SETTLE_END);
    const first = await draftOf(h);
    await cron(h, '2027-01-10T19:05:00Z');
    expect(await draftOf(h)).toEqual(first);
  });

  it('waits while an incident of the window is open', async () => {
    const { h } = await scenarioSetup({ leaveOpen: [1] });
    await cron(h, SETTLE_END);
    expect(await draftOf(h)).toBeNull();
  });

  it('still writes the draft with the narrator off, using template sentences and asking for narratives', async () => {
    const { h, summaries } = await scenarioSetup({ narrate: false });
    await cron(h, SETTLE_END);
    const d = (await draftOf(h))!;
    expect(d.complete).toBe(true);
    expect(d.sections.timeline.map((e) => e.text)).toContain(`Incident opened. ${templateNarrative(summaries[0]!)}`);
    expect(d.sections.openQuestions.filter((q) => q.includes('has no narrative'))).toHaveLength(2);
  });

  it('stays a draft until a person approves it, and records the approval', async () => {
    const { h } = await scenarioSetup();
    await cron(h, SETTLE_END);
    h.clock.set('2027-01-11T09:00:00Z');
    const approved = (await approveReportDraft(h.newContext(), regionId, 'reviewer@example.net'))!;
    expect(approved).toMatchObject({ status: 'approved', approvedBy: 'reviewer@example.net', approvedAt: '2027-01-11T09:00:00.000Z' });
    expect(approved.markdown).toContain('Approved by reviewer@example.net at 2027-01-11 09:00 UTC.');
    expect(await draftOf(h)).toEqual(approved);
    const audit = await h.ctx.repos.auditLog.list({ resource: 'reports' });
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0]).toMatchObject({ user: 'reviewer@example.net', action: 'update', resourceId: regionId, after: { status: 'approved' } });
    // Approving again changes nothing; a later cron never overwrites it.
    await approveReportDraft(h.newContext(), regionId, 'other@example.net');
    await cron(h, '2027-01-11T10:00:00Z');
    expect(await draftOf(h)).toEqual(approved);
    expect((await h.ctx.repos.auditLog.list({ resource: 'reports' })).items).toHaveLength(1);
  });

  it('logs a failing region and carries on', async () => {
    const { h } = await scenarioSetup();
    const ctx = h.newContext();
    ctx.raw.get = async () => {
      throw new Error('store down');
    };
    await expect(module.onCron!(ctx, new Date(SETTLE_END))).resolves.toBeUndefined();
    expect(h.log.entries.some((e) => e.level === 'error' && e.message === 'ai: report draft failed')).toBe(true);
  });
});
