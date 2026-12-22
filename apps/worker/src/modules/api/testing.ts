import { asHash, ipHash, type Event, type Hop, type IncidentSummary, type SampleInput, type ModuleContext, type SqlDatabase, type SqlStatement, type WorkerModule } from '@routemon/contracts';
import { createAccessVerifier, type AccessVerifier, type Jwk } from './access';

/**
 * Test kit for the api and admin modules: locally generated Access keys and tokens, a D1
 * seeded from the window-basic scenario fixture, and a query counter. Tests only; it never
 * fetches. Identical in both modules (a test checks the copies match).
 */

export const TEAM_DOMAIN = 'team.example.net';
export const AUD = 'test-aud';
export const ADMIN = 'admin@example.net';
export const VIEWER = 'viewer@example.net';
export const BASE = 'https://monitor.example.net';

export interface TestKeys {
  kid: string;
  jwk: Jwk;
  privateKey: CryptoKey;
}

export async function generateKeys(kid = 'test-key-1'): Promise<TestKeys> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  return { kid, jwk: { kid, kty: 'RSA', alg: 'RS256', n: pub.n!, e: pub.e! }, privateKey: pair.privateKey };
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));

export interface TokenOptions {
  email?: string | null;
  commonName?: string;
  aud?: string | string[];
  iss?: string;
  /** Seconds from now (by the test clock). */
  expiresIn?: number;
  nowMs?: number;
  kid?: string;
  alg?: string;
}

export async function signToken(keys: TestKeys, o: TokenOptions = {}): Promise<string> {
  const now = Math.floor((o.nowMs ?? Date.now()) / 1000);
  const header = { alg: o.alg ?? 'RS256', kid: o.kid ?? keys.kid, typ: 'JWT' };
  const claims: Record<string, unknown> = {
    aud: o.aud ?? [AUD],
    iss: o.iss ?? `https://${TEAM_DOMAIN}`,
    iat: now,
    exp: now + (o.expiresIn ?? 3600),
    sub: 'user-1',
    type: 'app',
  };
  if (o.email !== null) claims.email = o.email ?? VIEWER;
  if (o.commonName) claims.common_name = o.commonName;
  const input = `${b64urlJson(header)}.${b64urlJson(claims)}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

/** A verifier whose key fetch returns the given keys and records each call. */
export function localVerifier(jwks: () => Jwk[]): AccessVerifier & { fetches: string[] } {
  const fetches: string[] = [];
  const v = createAccessVerifier({
    fetchJwks: async (url) => {
      fetches.push(url);
      return { keys: jwks() };
    },
  });
  return Object.assign(v, { fetches });
}

/* ---------- query counting ---------- */

/** Wraps a database so every executed statement is counted. */
export function countingDb(db: SqlDatabase): SqlDatabase & { count: number; reset(): void } {
  const inner = new WeakMap<SqlStatement, SqlStatement>();
  const wrap = (s: SqlStatement): SqlStatement => {
    const w: SqlStatement = {
      bind: (...v) => wrap(s.bind(...v)),
      first: (...a) => {
        out.count += 1;
        return s.first(...a);
      },
      all: (...a) => {
        out.count += 1;
        return s.all(...a);
      },
      run: (...a) => {
        out.count += 1;
        return s.run(...a);
      },
    };
    inner.set(w, s);
    return w;
  };
  const out = {
    count: 0,
    reset() {
      out.count = 0;
    },
    prepare: (q: string) => wrap(db.prepare(q)),
    batch: <T>(statements: SqlStatement[]) => {
      out.count += statements.length;
      return db.batch<T>(statements.map((x) => inner.get(x) ?? x));
    },
  };
  return out as SqlDatabase & { count: number; reset(): void };
}

/* ---------- scenario seeding ---------- */

interface ScenarioSample {
  key: string;
  pathKey: string | null;
  [k: string]: unknown;
}

export interface Scenario {
  seed: unknown;
  targetId: string;
  watchedPrefixes: { prefix: string; parentRange: string; regionId: string | null; origin: 'published' | 'discovered' }[];
  paths: Record<string, { hops: unknown[] }>;
  samples: ScenarioSample[];
  bgpStates: Record<string, unknown>[];
  bgpUpdates: Record<string, unknown>[];
}

export interface ExpectedEvent {
  type: Event['type'];
  severity: Event['severity'];
  regionId: string | null;
  sourceId: string | null;
  targetId: string | null;
  prefix: string | null;
  occurredAt: string;
  sampleKey: string | null;
}

export interface SeededIds {
  campaignId: string;
  regionId: string;
  targetId: string;
  sampleIds: Map<string, number>;
  pathIds: Map<string, number>;
  eventIds: string[];
  incidentIds: string[];
}

type Repos = ModuleContext['repos'];

/**
 * Loads the scenario seed, paths, samples, BGP rows, the expected events and incidents into the
 * repositories, the way the collector, BGP and detector modules would have written them.
 */
export async function seedScenario(
  repos: Repos,
  scenario: Scenario,
  expected: { events: ExpectedEvent[]; incidents: { anchorType: string; summary: IncidentSummary }[] },
  loadSeed: (repos: Repos, seed: unknown, o: { now: string }) => Promise<unknown>,
): Promise<SeededIds> {
  await loadSeed(repos, scenario.seed, { now: '2027-01-01T00:00:00Z' });
  const campaignId = (scenario.seed as { campaign: { id: string } }).campaign.id;
  const pathIds = new Map<string, number>();
  for (const [key, p] of Object.entries(scenario.paths)) {
    const hops = p.hops as Hop[];
    const { id } = await repos.paths.insertIfAbsent({
      ipHash: await ipHash(hops),
      asHash: await asHash(hops),
      hops,
      hopCount: hops.length,
      firstSeenAt: '2027-01-07T00:00:00Z',
      enrichedAt: null,
    });
    pathIds.set(key, id);
  }
  const sampleIds = new Map<string, number>();
  const byKey = new Map<string, ScenarioSample>();
  for (const s of scenario.samples) {
    const { key, pathKey, ...rest } = s;
    const { id } = await repos.samples.insertIfAbsent({ ...(rest as unknown as SampleInput), pathId: pathKey ? pathIds.get(pathKey)! : null });
    sampleIds.set(key, id);
    byKey.set(key, s);
  }
  for (const w of scenario.watchedPrefixes) {
    await repos.watchedPrefixes.upsert({ campaignId, ...w, firstSeenAt: '2027-01-01T00:00:00Z', lastSeenAt: '2027-01-09T19:00:00Z', active: true });
  }
  for (const st of scenario.bgpStates) await repos.bgpStates.insert(st as never);
  await repos.bgpUpdates.insertBatch(scenario.bgpUpdates as never);

  // Events: path shifts point at the pair's previous and current path.
  const eventIds: string[] = [];
  const events: Event[] = [];
  expected.events.forEach((e, i) => {
    const sample = e.sampleKey ? byKey.get(e.sampleKey) : undefined;
    let before: Event['before'] = null;
    let after: Event['after'] = null;
    if (sample && e.type === 'AS_PATH_SHIFT') {
      const pair = scenario.samples.filter((s) => s.sourceId === sample.sourceId && s.targetId === sample.targetId);
      const prev = pair[pair.indexOf(sample) - 1];
      before = prev?.pathKey ? { kind: 'path', id: pathIds.get(prev.pathKey)! } : null;
      after = sample.pathKey ? { kind: 'path', id: pathIds.get(sample.pathKey)! } : null;
    } else if (sample) {
      after = { kind: 'sample', id: sampleIds.get(sample.key)! };
    }
    const id = `evt-${String(i + 1).padStart(3, '0')}-${e.type.toLowerCase()}`;
    eventIds.push(id);
    events.push({
      id,
      campaignId,
      type: e.type,
      severity: e.severity,
      regionId: e.regionId,
      sourceId: e.sourceId,
      targetId: e.targetId,
      prefix: e.prefix,
      occurredAt: e.occurredAt,
      detectedAt: e.occurredAt,
      before,
      after,
      detail: {},
      incidentId: null,
      ruleVersion: 1,
    });
  });
  for (const e of events) await repos.events.insertIfAbsent(e);

  const incidentIds: string[] = [];
  for (const [i, inc] of expected.incidents.entries()) {
    const id = `inc-${i + 1}`;
    const members = events.filter((e) => e.regionId === inc.summary.region.id && e.occurredAt >= inc.summary.openedAt && e.occurredAt <= inc.summary.closedAt);
    const anchor = members.find((e) => e.type === inc.anchorType) ?? null;
    await repos.incidents.open({ id, campaignId, regionId: inc.summary.region.id, openedAt: inc.summary.openedAt, anchorEventId: anchor?.id ?? null });
    await repos.events.assignIncident(members.map((e) => e.id), id);
    const summary = { ...inc.summary, incidentId: id, anchorEventId: anchor?.id ?? null };
    await repos.incidents.close(id, summary.closedAt, summary);
    incidentIds.push(id);
  }

  const regionId = scenario.watchedPrefixes[0]!.regionId!;
  return { campaignId, regionId, targetId: scenario.targetId, sampleIds, pathIds, eventIds, incidentIds };
}

/** Sends a request through a module and parses the JSON answer. */
export async function call(
  module: WorkerModule,
  ctx: ModuleContext,
  method: string,
  path: string,
  options: { token?: string | null; body?: unknown; cookie?: string } = {},
): Promise<{ status: number; body: any; response: Response | null }> {
  const headers: Record<string, string> = {};
  if (options.token) headers['cf-access-jwt-assertion'] = options.token;
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  const response = await module.fetch!(new Request(BASE + path, init), ctx);
  if (!response) return { status: 0, body: null, response };
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, response };
}
