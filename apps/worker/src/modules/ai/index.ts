import type { ModuleContext, WorkerModule } from '@routemon/contracts';
import { handleIncidentClosed } from './narrate';
import { draftReports } from './report';

/**
 * The ai module: event narration on incident.closed and the post-window report draft. It
 * reads incident summaries and report data and writes text; it takes no part in detection.
 * Registered in src/index.ts. Imports only @routemon/contracts and files in this folder.
 */

export async function onCron(ctx: ModuleContext, at: Date): Promise<void> {
  await draftReports(ctx, at);
}

export const module: WorkerModule = {
  name: 'ai',
  onCron,
  handlers: {
    'incident.closed': handleIncidentClosed,
  },
};

export { NARRATION_PROMPT_VERSION, narrateIncident, narrationKey } from './narrate';
export { REPORT_TEMPLATE_VERSION, approveReportDraft, getReportDraft, reportKey } from './report';
