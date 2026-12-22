import { ReportDraft, reportDraftKey, type api } from '@routemon/contracts';
import { HttpError, notFound } from './http';
import { writeAudit, type HookContext } from './resources';

/**
 * Approval of a region's post-window report draft. The draft lives in the raw store at
 * reportDraftKey(regionId, windowEnd), written by the ai module; this route flips its status.
 *
 * The approver is the caller from the Access check, never the request body. Approving an
 * approved draft returns it unchanged and writes no audit row. A stored draft that does not
 * parse answers 500 (logged) and is left as it is, as on the read route.
 */

export const REPORT_DRAFTS_RESOURCE = 'report-drafts';

async function readDraft(h: HookContext, regionId: string): Promise<{ key: string; draft: ReportDraft }> {
  const region = await h.ctx.repos.regions.get(regionId);
  if (!region) throw notFound('no such region');
  const key = reportDraftKey(region.id, region.windowEnd);
  const body = await h.ctx.raw.get(key);
  if (body === null) throw notFound('no report draft for this region yet');
  let parsed: ReturnType<typeof ReportDraft.safeParse> | null = null;
  try {
    parsed = ReportDraft.safeParse(JSON.parse(body));
  } catch {
    parsed = null;
  }
  if (!parsed?.success) {
    h.ctx.log.error('stored report draft is invalid', { module: 'admin', key, error: parsed ? parsed.error.issues.slice(0, 3).map((i) => i.message).join('; ') : 'not JSON' });
    throw new HttpError(500, 'internal', 'stored report draft is invalid');
  }
  return { key, draft: parsed.data };
}

export async function approveReportDraft(h: HookContext, regionId: string): Promise<api.ReportDraftResponse> {
  const { key, draft } = await readDraft(h, regionId);
  if (draft.status === 'approved') return { draft };
  const approved = ReportDraft.parse({ ...draft, status: 'approved', approvedBy: h.identity.user, approvedAt: h.now });
  await h.ctx.raw.put(key, JSON.stringify(approved), { regionId: approved.regionId, status: approved.status });
  await writeAudit(
    h,
    'update',
    REPORT_DRAFTS_RESOURCE,
    regionId,
    { status: draft.status },
    { status: approved.status, approvedBy: approved.approvedBy, approvedAt: approved.approvedAt },
  );
  return { draft: approved };
}
