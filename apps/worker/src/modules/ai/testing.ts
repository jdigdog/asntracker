import type { BgpStateInput, IncidentSummary, ModuleContext, NarrationRequest, Narration, Narrator, Providers } from '@routemon/contracts';
import { loadScenario } from '@routemon/contracts/fixtures';
import { FakeRawStore, NO_PROVIDERS, captureLogger, createTestContext, createTestDb, fixedClock } from '@routemon/contracts/testing';
import { createRepositories, createSettingsReader, loadSeed } from '@routemon/storage';

/**
 * Test support for this module: the window-basic scenario loaded into a test database, and
 * scripted narrators. Synthetic values only. Not imported by production code.
 */

interface Scenario {
  seed: { campaign: { id: string } } & Record<string, unknown>;
  watchedPrefixes: { prefix: string; parentRange: string; regionId: string; origin: 'published' | 'discovered' }[];
  bgpStates: BgpStateInput[];
}

const fixtures = loadScenario();
export const scenario = fixtures.scenario as unknown as Scenario;
export const expectedIncidents = (fixtures.expectedIncidents as unknown as { incidents: { anchorType: string; summary: IncidentSummary }[] }).incidents;
export const campaignId = scenario.seed.campaign.id;
export const regionId = expectedIncidents[0]!.summary.region.id;
export const SEED_AT = '2027-01-07T16:00:00Z';

/** Incident id used for the i-th expected incident. */
export const incidentIdOf = (i: number) => `inc:test-${i + 1}`;
/** The i-th expected summary, under its test incident id. */
export const summaryOf = (i: number): IncidentSummary => ({ ...expectedIncidents[i]!.summary, incidentId: incidentIdOf(i) });

/** Narrator that answers from a script; each entry is a reply or an error to throw. */
export class ScriptedNarrator implements Narrator {
  readonly key = 'scripted';
  readonly requests: NarrationRequest[] = [];
  constructor(private readonly reply: (request: NarrationRequest, call: number) => string | Error) {}
  async narrate(request: NarrationRequest): Promise<Narration> {
    this.requests.push(request);
    const r = this.reply(request, this.requests.length);
    if (r instanceof Error) throw r;
    return { text: r, model: request.model, promptVersion: request.promptVersion };
  }
}

/** Plausible model replies for the scenario's incidents: every fact copied from the summary. */
export const GOOD_REPLIES: Record<number, string> = {
  0: 'At 17:03 UTC on 2027-01-09 the origin of 192.0.2.0/24 in Region A changed from AS64496 to AS64500, which reached 100% peer visibility. Metro A shifted path and saw peak loss of 33.3% for 4 minutes, while Metro B and Metro C shifted path without loss. The incident closed at 17:16:30 UTC after 13.5 minutes.',
  1: 'Between 17:40:30 UTC and 17:50:30 UTC Metro C could not reach Region A, with 100% loss for 2 minutes. The origin of 192.0.2.0/24 stayed AS64500 with full peer visibility.',
};

/** A corrupted reply: invented time, ASN, prefix and count. */
export const CORRUPTED_REPLY = 'At 17:05 UTC AS64999 replaced AS64496 for 198.51.100.0/24, affecting 7 sources in Region A.';

export interface Setup {
  ctx: ModuleContext & { pending: Promise<unknown>[] };
  raw: FakeRawStore;
  log: ReturnType<typeof captureLogger>;
  clock: ReturnType<typeof fixedClock>;
  newContext(): ModuleContext;
}

export async function setup(options: { narrator?: Narrator | null; enabled?: boolean; at?: string } = {}): Promise<Setup> {
  const db = createTestDb();
  const repos = createRepositories(db);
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

/** Stores the scenario's BGP states, as the poller would have by the end of the settle period. */
export async function storeBgpStates(ctx: ModuleContext): Promise<void> {
  for (const s of scenario.bgpStates) await ctx.repos.bgpStates.insert(s);
}

/** Opens and closes the scenario's incidents as the detector does. */
export async function storeIncidents(ctx: ModuleContext, options: { leaveOpen?: number[] } = {}): Promise<IncidentSummary[]> {
  const out: IncidentSummary[] = [];
  for (let i = 0; i < expectedIncidents.length; i++) {
    const summary = summaryOf(i);
    await ctx.repos.incidents.open({ id: summary.incidentId, campaignId, regionId: summary.region.id, openedAt: summary.openedAt, anchorEventId: null });
    if (!options.leaveOpen?.includes(i)) await ctx.repos.incidents.close(summary.incidentId, summary.closedAt, summary);
    out.push(summary);
  }
  return out;
}
