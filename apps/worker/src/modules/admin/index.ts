import { ROUTES, type AuditAction, type ModuleContext, type RouteSpec, type WorkerModule } from '@routemon/contracts';
import { authorize, createAccessVerifier, type AccessVerifier } from './access';
import { exportConfig, importConfig, putSetting } from './config';
import {
  compilePath,
  json,
  loadSettings,
  matchPath,
  notFound,
  openRange,
  pageLimit,
  parseParams,
  toErrorResponse,
  withCursor,
  type RoutePattern,
} from './http';
import { dohResolver, type HostResolver } from './net';
import {
  ResourceRegistry,
  createRow,
  getAction,
  getRow,
  listRows,
  postAction,
  removeRow,
  updateRow,
  type AdminResource,
  type HookContext,
} from './resources';
import { approveReportDraft } from './report-drafts';
import { targetsResource } from './targets';

/**
 * The admin module: everything under /api/admin. Every request needs a valid Access token and
 * the admin role (decided from access.admin_emails; see access.ts) before any route is matched.
 *
 * Fixed routes: _modules, audit-log, settings, config export/import, report-drafts approve
 * (matched before the generic routes, so they never reach the resource layer). Everything else is served
 * by the generic resource layer for any registered resource:
 *   GET    /api/admin/<resource>                         list (filterable fields, cursor, limit)
 *   POST   /api/admin/<resource>                         create
 *   GET    /api/admin/<resource>/<id>                    get
 *   PATCH  /api/admin/<resource>/<id>                    update
 *   DELETE /api/admin/<resource>/<id>                    delete or retire, per delete policy
 *   POST   /api/admin/<resource>/<id>/<action>           action (e.g. targets test)
 *   GET    /api/admin/<resource>/<id>/<action>/<subId>   action result
 * Every write writes exactly one audit_log row.
 */

export interface AdminModuleOptions {
  verifier?: AccessVerifier;
  resolve?: HostResolver;
  /** Replaces the registered resources (tests add throwaway ones this way). */
  resources?: (defaults: AdminResource[]) => AdminResource[];
}

type Ctx = { h: HookContext; request: Request; url: URL; params: Record<string, unknown>; path: Record<string, string> };
type Handler = (c: Ctx) => Promise<{ status: number; body: unknown }>;

const ok = (body: unknown, status = 200) => ({ status, body });

/** The admin routes in the contract table. */
export const ADMIN_ROUTES: RouteSpec[] = ROUTES.filter((r) => r.admin);

export function createAdminModule(options: AdminModuleOptions = {}): WorkerModule & { registry: ResourceRegistry } {
  const verifier = options.verifier ?? createAccessVerifier();
  const defaults = [targetsResource({ resolve: options.resolve ?? dohResolver() })];
  const registry = new ResourceRegistry(options.resources ? options.resources(defaults) : defaults);

  const fixed: Record<string, Handler> = {
    listAdminModules: async () => ok({ modules: registry.all().map((r) => r.definition) }),
    listAuditLog: async ({ h, params: p }) => {
      const range = openRange(p.from, p.to, h.ctx.clock.now());
      const page = await withCursor(() =>
        h.ctx.repos.auditLog.list(
          {
            ...(p.user !== undefined ? { user: p.user as string } : {}),
            ...(p.resource !== undefined ? { resource: p.resource as string } : {}),
            ...(range ? { range } : {}),
          },
          { limit: pageLimit(p.limit, h.settings), ...(p.cursor !== undefined ? { cursor: p.cursor as string } : {}) },
        ),
      );
      // The repository filter has no action field yet (contract request); filter the page here.
      const action = p.action as AuditAction | undefined;
      return ok(action ? { ...page, items: page.items.filter((e) => e.action === action) } : page);
    },
    listSettings: async ({ h }) => ok({ items: await h.ctx.repos.settings.getAll() }),
    putSetting: async ({ h, request, params }) => ok(await putSetting(params.key as string, request, h)),
    exportConfig: async ({ h }) => ok(await exportConfig(registry, h)),
    importConfig: async ({ h, request }) => ok(await importConfig(registry, request, h)),
    approveReportDraft: async ({ h, params }) => ok(await approveReportDraft(h, params.regionId as string)),
  };

  const generic: { pattern: RoutePattern; handler: Handler }[] = [
    { pattern: compilePath('get', '/api/admin/{resource}'), handler: async (c) => ok(await listRows(registry.get(c.path.resource!), c.url, c.h)) },
    { pattern: compilePath('post', '/api/admin/{resource}'), handler: async (c) => ok(await createRow(registry.get(c.path.resource!), c.request, c.h), 201) },
    { pattern: compilePath('get', '/api/admin/{resource}/{id}'), handler: async (c) => ok(await getRow(registry.get(c.path.resource!), c.path.id!, c.h)) },
    {
      pattern: compilePath('patch', '/api/admin/{resource}/{id}'),
      handler: async (c) => ok(await updateRow(registry.get(c.path.resource!), c.path.id!, c.request, c.h)),
    },
    { pattern: compilePath('delete', '/api/admin/{resource}/{id}'), handler: async (c) => ok(await removeRow(registry.get(c.path.resource!), c.path.id!, c.h)) },
    {
      pattern: compilePath('post', '/api/admin/{resource}/{id}/{action}'),
      handler: async (c) => postAction(registry.get(c.path.resource!), c.path.id!, c.path.action!, c.h),
    },
    {
      pattern: compilePath('get', '/api/admin/{resource}/{id}/{action}/{subId}'),
      handler: async (c) => ok(await getAction(registry.get(c.path.resource!), c.path.id!, c.path.action!, c.path.subId!, c.h)),
    },
  ];

  // Contract routes with a fixed handler; the rest of the contract admin routes are generic.
  const fixedRoutes = ADMIN_ROUTES.filter((r) => fixed[r.operationId]).map((spec) => ({ spec, pattern: compilePath(spec.method, spec.path) }));

  async function route(request: Request, url: URL, h: HookContext) {
    for (const r of fixedRoutes) {
      const path = matchPath(r.pattern, request.method, url.pathname);
      if (path) return fixed[r.spec.operationId]!({ h, request, url, path, params: parseParams(r.spec, url, path) });
    }
    for (const g of generic) {
      const path = matchPath(g.pattern, request.method, url.pathname);
      if (path) return g.handler({ h, request, url, path, params: {} });
    }
    throw notFound('no such route');
  }

  return {
    name: 'admin',
    registry,
    async fetch(request: Request, ctx: ModuleContext): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.pathname !== '/api/admin' && !url.pathname.startsWith('/api/admin/')) return null;
      try {
        const settings = await loadSettings(ctx);
        const identity = await authorize(request, ctx, settings, verifier, 'admin');
        const h: HookContext = { ctx, settings, identity, now: ctx.clock.now().toISOString() };
        const { status, body } = await route(request, url, h);
        return json(status, body);
      } catch (e) {
        return toErrorResponse(e, ctx, 'admin');
      }
    },
  };
}

export const module: WorkerModule = createAdminModule();
