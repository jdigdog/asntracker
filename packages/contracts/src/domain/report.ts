import { z } from 'zod';
import { Id, IsoTimestamp, Json } from '../common';
import { AffectedSource } from './incident';

export const ReportDraftStatus = z.enum(['draft', 'approved']).meta({ id: 'ReportDraftStatus' });
export type ReportDraftStatus = z.infer<typeof ReportDraftStatus>;

/**
 * The post-window report draft of one region and window. Written once by the ai module when the
 * region's settle period ends, read by the api module, approved by an admin through the admin
 * module. Stored in the raw store at reportDraftKey(regionId, windowEnd).
 *
 * All text is plain text: renderers must escape it. `markdown` carries no approval status line;
 * show `status`, `approvedBy` and `approvedAt` from the fields.
 */
export const ReportDraft = z
  .object({
    kind: z.literal('report'),
    version: z.literal(1),
    status: ReportDraftStatus,
    approvedBy: z.string().nullable(),
    approvedAt: IsoTimestamp.nullable(),
    regionId: Id,
    campaignId: Id,
    windowEnd: IsoTimestamp,
    generatedAt: IsoTimestamp,
    templateVersion: z.string().min(1),
    /** True when the settle period is over, nothing was truncated and every incident is closed. */
    complete: z.boolean(),
    /** The facts every sentence was built from (module-defined shape). */
    input: Json,
    sections: z.object({
      summary: z.string(),
      timeline: z.array(z.object({ at: IsoTimestamp, text: z.string() })),
      impactBySource: z.array(AffectedSource),
      openQuestions: z.array(z.string()),
    }),
    markdown: z.string(),
  })
  .meta({ id: 'ReportDraft' });
export type ReportDraft = z.infer<typeof ReportDraft>;

/** Raw-store key of a region's report draft for one window. */
export const reportDraftKey = (regionId: string, windowEnd: string): string =>
  `report-drafts/${encodeURIComponent(regionId)}/${windowEnd}.json`;
