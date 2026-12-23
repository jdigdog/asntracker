import { ROUTES, type ModuleContext, type RouteSpec, type WorkerModule } from '@routemon/contracts';
import { authorize, createAccessVerifier, type AccessVerifier } from './access';
import { compilePath, json, loadSettings, matchPath, parseParams, toErrorResponse, type RoutePattern } from './http';
import * as reads from './reads';

/**
 * The api module: read routes from the contract route table (every non-admin route).
 *
 * Every request passes the Access check first (see access.ts). Unknown paths answer null so a
 * later module (e.g. V2 ask-the-data routes) can claim them; /api/admin/* belongs to the admin
 * module.
 *
 * Worst-case D1 queries per request (Workers Paid allows 1,000 per invocation). Every request
 * also reads the settings table once.
 *   timeline   1 settings + 1 region + 20 sample pages + 10 bgp_state pages + 1 update buckets
 *              + 1 coverage gaps + 4 event pages + ceil(distinct paths / 90) path reads
 *              (at most 10,000 samples, so at most 112) = 38 typical, 150 absolute ceiling
 *   mesh       1 settings + 1 campaign + 1 regions + 1 sources + 4 target pages + 1 latest
 *              per pair + 8 event pages per region with targets + ceil(paths / 90)
 *   asns       1 settings + 1 campaign + 1 regions + 1 sources, + 1 quota batch (2 statements)
 *              only when a name is not cached (names come from the lookup, at most 25 network
 *              lookups per request and 8 in flight, out of the shared 5-minute quota)
 *   announcements  1 settings + 1 campaign + 1 regions + 1 watched prefixes + 1 sightings
 *   report     1 settings + 1 region + 1 watched prefixes + 10 bgp_state pages + 2 incident pages
 *   draft      1 settings + 1 region (the draft itself is one raw-store read)
 *   others     at most 5
 */

export interface ApiModuleOptions {
  verifier?: AccessVerifier;
}

type Handler = (r: reads.ReadCtx) => unknown;

const HANDLERS: Record<string, { handler: Handler; status: number }> = {
  getHealth: { handler: reads.health, status: 200 },
  getMe: { handler: reads.me, status: 200 },
  listCampaigns: { handler: reads.listCampaigns, status: 200 },
  getCampaign: { handler: reads.getCampaign, status: 200 },
  listAsns: { handler: reads.listAsns, status: 200 },
  getAsnAnnouncements: { handler: reads.asnAnnouncements, status: 200 },
  getMesh: { handler: reads.mesh, status: 200 },
  getRegionTimeline: { handler: reads.timeline, status: 200 },
  getSamplePath: { handler: reads.samplePath, status: 200 },
  getEventPaths: { handler: reads.eventPaths, status: 200 },
  getAsPaths: { handler: reads.asPaths, status: 200 },
  listIncidents: { handler: reads.listIncidents, status: 200 },
  getIncident: { handler: reads.getIncident, status: 200 },
  getRegionReport: { handler: reads.report, status: 200 },
  getRegionReportDraft: { handler: reads.reportDraft, status: 200 },
};

/** The read routes this module serves: every non-admin route in the contract table. */
export const READ_ROUTES: RouteSpec[] = ROUTES.filter((r) => !r.admin);

const isAdminPath = (p: string) => p === '/api/admin' || p.startsWith('/api/admin/');

export function createApiModule(options: ApiModuleOptions = {}): WorkerModule {
  const verifier = options.verifier ?? createAccessVerifier();
  const routes: { spec: RouteSpec; pattern: RoutePattern }[] = READ_ROUTES.map((spec) => {
    if (!HANDLERS[spec.operationId]) throw new Error(`no handler for ${spec.operationId}`);
    return { spec, pattern: compilePath(spec.method, spec.path) };
  });

  return {
    name: 'api',
    async fetch(request: Request, ctx: ModuleContext): Promise<Response | null> {
      const url = new URL(request.url);
      if (isAdminPath(url.pathname)) return null;
      let hit: { spec: RouteSpec; path: Record<string, string> } | null = null;
      for (const r of routes) {
        const path = matchPath(r.pattern, request.method, url.pathname);
        if (path) {
          hit = { spec: r.spec, path };
          break;
        }
      }
      if (!hit) return null;
      try {
        const settings = await loadSettings(ctx);
        const identity = await authorize(request, ctx, settings, verifier, 'read');
        const params = parseParams(hit.spec, url, hit.path);
        const { handler, status } = HANDLERS[hit.spec.operationId]!;
        return json(status, await handler({ ctx, settings, identity, params }));
      } catch (e) {
        return toErrorResponse(e, ctx, 'api');
      }
    },
  };
}

export const module: WorkerModule = createApiModule();
