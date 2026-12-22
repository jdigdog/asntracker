import { ReportDraft, makeMessage, type BgpStateInput, type IncidentClosed, type IncidentSummary, type ModuleContext, type Narrator, type Providers } from '@routemon/contracts';
import { loadScenario } from '@routemon/contracts/fixtures';
import { FakeRawStore, NO_PROVIDERS, captureLogger, createTestContext, createTestDb, fixedClock } from '@routemon/contracts/testing';
import { createRepositories, createSettingsReader, loadSeed } from '@routemon/storage';
import { describe, expect, it, vi } from 'vitest';
import { checkGrounding, incidentFacts, incidentRules } from './grounding';
import { module } from './index';
import { NARRATION_PROMPT_VERSION, NarrationUnavailableError, narrationKey, type NarrationTrace } from './narrate';
import { buildDraft, mdText, reportKey, type AiReportDraft } from './report';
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
      expect(checkGrounding(inc.narrative!, incidentFacts(s), incidentRules(s, 700)).ok).toBe(true);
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
    expect(checkGrounding(inc.narrative!, incidentFacts(s!), incidentRules(s!, 700)).ok).toBe(true);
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

  it('catches a reply that writes an invented count in words and stores the template sentence', async () => {
    const narrator = new ScriptedNarrator(() => 'Seven sources in Region A shifted path over twenty minutes.');
    const h = await setup({ narrator });
    const [s] = await storeIncidents(h.ctx);
    await deliver(h, closedMessage(s!));
    const inc = (await h.ctx.repos.incidents.get(s!.incidentId))!;
    expect(narrator.requests).toHaveLength(2);
    expect(inc.narrativeStatus).toBe('template');
    expect(inc.narrative).toBe(templateNarrative(s!));
    expect((await trace(h, s!)).attempts[0]!.problems).toEqual(expect.arrayContaining(['number "Seven" not in input', 'number "twenty" not in input']));
  });

  it('marks the narrative failed, keeps the facts and throws for a queue retry when the provider fails every attempt', async () => {
    const narrator = new ScriptedNarrator(() => new Error('model unavailable'));
    const h = await setup({ narrator });
    const [s] = await storeIncidents(h.ctx);
    await expect(deliver(h, closedMessage(s!))).rejects.toBeInstanceOf(NarrationUnavailableError);
    const inc = (await h.ctx.repos.incidents.get(s!.incidentId))!;
    // The thrown error used up an attempt; the retry ran too.
    expect(narrator.requests).toHaveLength(2);
    expect(inc).toMatchObject({ status: 'closed', summary: s, narrative: null, narrativeStatus: 'failed', narrativeInput: s, narrativeModel: 'test-model' });
    const t = await trace(h, s!);
    expect(t.status).toBe('failed');
    expect(t.attempts.map((a) => a.error)).toEqual([expect.stringMatching(/model unavailable/), expect.stringMatching(/model unavailable/)]);

    // The queue's redelivery tries again.
    await expect(deliver(h, closedMessage(s!))).rejects.toBeInstanceOf(NarrationUnavailableError);
    expect(narrator.requests).toHaveLength(4);
  });

  it('uses the retry after a thrown error', async () => {
    const narrator = new ScriptedNarrator((_req, call) => (call === 1 ? new Error('3040: capacity exceeded') : GOOD_REPLIES[0]!));
    const h = await setup({ narrator });
    const [s] = await storeIncidents(h.ctx);
    await deliver(h, closedMessage(s!));
    const inc = (await h.ctx.repos.incidents.get(s!.incidentId))!;
    expect(narrator.requests).toHaveLength(2);
    expect(inc.narrativeStatus).toBe('generated');
    expect(inc.narrative).toBe(GOOD_REPLIES[0]);
  });

  it('takes the attempt count and the length limit from settings', async () => {
    const narrator = new ScriptedNarrator(() => CORRUPTED_REPLY);
    const h = await setup({ narrator });
    await h.ctx.repos.settings.set('ai.narrator.attempts', 3, 'test', SEED_AT);
    const [s] = await storeIncidents(h.ctx);
    await deliver(h, closedMessage(s!));
    expect(narrator.requests).toHaveLength(3);

    const short = new ScriptedNarrator(() => GOOD_REPLIES[0]!);
    const h2 = await setup({ narrator: short });
    await h2.ctx.repos.settings.set('ai.narrator.max_chars', 50, 'test', SEED_AT);
    const [s2] = await storeIncidents(h2.ctx);
    await deliver(h2, closedMessage(s2!));
    expect((await h2.ctx.repos.incidents.get(s2!.incidentId))!.narrativeStatus).toBe('template');
    expect((await trace(h2, s2!)).attempts[0]!.problems).toContain('longer than 50 characters');
  });

  it('bounds a model call by ai.narrator.timeout_seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const narrator: Narrator = { key: 'hung', narrate: () => new Promise(() => {}) };
      const h = await setup({ narrator });
      await h.ctx.repos.settings.set('ai.narrator.timeout_seconds', 5, 'test', SEED_AT);
      const [s] = await storeIncidents(h.ctx);
      const done = expect(deliver(h, closedMessage(s!))).rejects.toBeInstanceOf(NarrationUnavailableError);
      await vi.advanceTimersByTimeAsync(10_000);
      await done;
      expect((await trace(h, s!)).attempts.map((a) => a.error)).toEqual([expect.stringMatching(/timed out after 5 s/), expect.stringMatching(/timed out after 5 s/)]);
    } finally {
      vi.useRealTimers();
    }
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

/** The stored draft, checked against the contract schema. */
async function draftOf(h: Setup): Promise<AiReportDraft | null> {
  const region = (await h.ctx.repos.regions.get(regionId))!;
  const body = await h.raw.get(reportKey(region));
  return body === null ? null : (ReportDraft.parse(JSON.parse(body)) as unknown as AiReportDraft);
}

/** Counts the reads that build report data. */
function spyReportReads(h: Setup) {
  return {
    bgpStates: vi.spyOn(h.ctx.repos.bgpStates, 'listForRegion'),
    incidents: vi.spyOn(h.ctx.repos.incidents, 'list'),
    findOpen: vi.spyOn(h.ctx.repos.incidents, 'findOpen'),
  };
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
    expect(d).toMatchObject({
      kind: 'report',
      status: 'draft',
      approvedBy: null,
      approvedAt: null,
      regionId,
      campaignId,
      windowEnd: '2027-01-09T19:00:00Z',
      generatedAt: '2027-01-10T19:00:00.000Z',
      templateVersion: 'report-v1',
      complete: true,
    });
    expect(reportKey((await h.ctx.repos.regions.get(regionId))!)).toBe(`report-drafts/${encodeURIComponent(regionId)}/2027-01-09T19:00:00Z.json`);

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

    // One page of markdown with no approval status line: status lives in the fields.
    expect(d.markdown).toMatch(/^# Post-window report: Region A \(AS64500\)\n\nGenerated 2027-01-10 19:00 UTC from template report-v1\.\n/);
    expect(d.markdown).not.toMatch(/draft|approved/i);
    for (const heading of ['## Summary', '## Timeline (UTC)', '## Impact by source', '## Open questions']) expect(d.markdown).toContain(heading);
    expect(d.markdown.split('\n').length).toBeLessThan(60);

    // Only region A's settle period is over.
    expect([...h.raw.objects.keys()].filter((k) => k.startsWith('report-drafts/'))).toEqual([reportKey((await h.ctx.repos.regions.get(regionId))!)]);
  });

  it('writes the draft once', async () => {
    const { h } = await scenarioSetup();
    await cron(h, SETTLE_END);
    const first = await draftOf(h);
    await cron(h, '2027-01-10T19:05:00Z');
    expect(await draftOf(h)).toEqual(first);
  });

  it('waits while an incident of the window is open, without reading the report data', async () => {
    const { h } = await scenarioSetup({ leaveOpen: [1] });
    const reads = spyReportReads(h);
    await cron(h, SETTLE_END);
    await cron(h, '2027-01-11T18:59:00Z');
    expect(await draftOf(h)).toBeNull();
    expect(reads.findOpen).toHaveBeenCalledTimes(2);
    expect(reads.bgpStates).not.toHaveBeenCalled();
    expect(reads.incidents).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('writes an incomplete draft once ai.report.wait_hours have passed with an incident still open', async () => {
    const { h } = await scenarioSetup({ leaveOpen: [1] });
    await cron(h, '2027-01-11T19:00:00Z');
    const d = (await draftOf(h))!;
    expect(d.complete).toBe(false);
    expect(d.sections.openQuestions).toContain('The incident opened at 2027-01-09 17:40:30 UTC is still open.');
    expect(d.markdown).toContain('Data incomplete: see the open questions.');
  });

  it('takes the wait from settings', async () => {
    const { h } = await scenarioSetup({ leaveOpen: [1] });
    await h.ctx.repos.settings.set('ai.report.wait_hours', 0, 'test', SEED_AT);
    await cron(h, SETTLE_END);
    expect((await draftOf(h))!.complete).toBe(false);
  });

  it('does not wait for an incident opened after the settle period', async () => {
    const { h } = await scenarioSetup();
    await h.ctx.repos.incidents.open({ id: 'inc:later', campaignId, regionId, openedAt: '2027-01-10T20:00:00Z', anchorEventId: null });
    await cron(h, '2027-01-10T20:05:00Z');
    expect((await draftOf(h))!.complete).toBe(true);
  });

  it('stops checking a region ai.report.check_days after its settle period', async () => {
    const { h } = await scenarioSetup();
    const reads = spyReportReads(h);
    await cron(h, '2027-01-24T19:01:00Z');
    expect(await draftOf(h)).toBeNull();
    expect(reads.findOpen).not.toHaveBeenCalledWith(regionId);
    expect(reads.bgpStates).not.toHaveBeenCalledWith(regionId, expect.anything(), expect.anything());
    vi.restoreAllMocks();
    await cron(h, '2027-01-24T18:59:00Z');
    expect(await draftOf(h)).not.toBeNull();
  });

  it('still writes the draft with the narrator off, using template sentences and asking for narratives', async () => {
    const { h, summaries } = await scenarioSetup({ narrate: false });
    await cron(h, SETTLE_END);
    const d = (await draftOf(h))!;
    expect(d.complete).toBe(true);
    expect(d.sections.timeline.map((e) => e.text)).toContain(`Incident opened. ${templateNarrative(summaries[0]!)}`);
    expect(d.sections.openQuestions.filter((q) => q.includes('has no narrative'))).toHaveLength(2);
  });

  it('never overwrites a draft a person has approved', async () => {
    const { h } = await scenarioSetup();
    await cron(h, SETTLE_END);
    const region = (await h.ctx.repos.regions.get(regionId))!;
    // The admin module approves through the status fields; the markdown is unchanged.
    const approved = { ...(await draftOf(h))!, status: 'approved' as const, approvedBy: 'reviewer@example.net', approvedAt: '2027-01-11T09:00:00Z' };
    await h.raw.put(reportKey(region), JSON.stringify(approved), {});
    await cron(h, '2027-01-11T10:00:00Z');
    expect(await draftOf(h)).toEqual(approved);
  });

  it('escapes names in the markdown, and keeps the section text plain', async () => {
    const { h } = await scenarioSetup();
    await cron(h, SETTLE_END);
    const d = (await draftOf(h))!;
    const name = '<img src=x onerror=alert(1)> *Region* [x](http://example.net) | A';
    const metro = '<script>M</script>_1_';
    const input = { ...d.input, region: { ...d.input.region, name }, impactBySource: d.input.impactBySource.map((a) => ({ ...a, metro })) };
    const evil = buildDraft(input, d.generatedAt, SETTLE_END);
    expect(evil.sections.summary).toContain(name);
    expect(evil.markdown).not.toMatch(/<img|<script|[^\\]\]\(http/);
    expect(evil.markdown).toContain(`# Post-window report: ${mdText(name)} (AS64500)`);
    expect(mdText(name)).toBe('&lt;img src=x onerror=alert(1)&gt; \\*Region\\* \\[x\\](http://example.net) \\| A');
    expect(mdText('192.0.2.0/24 changed')).toBe('192\\.0.2.0/24 changed');
    expect(mdText('- item')).toBe('\\- item');
    expect(evil.markdown).toContain(`| ${mdText(metro)} |`);
    expect(() => ReportDraft.parse(JSON.parse(JSON.stringify(evil)))).not.toThrow();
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
