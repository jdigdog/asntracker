import type { IncidentSummary, NarrationPromptVersion } from '@routemon/contracts';

/**
 * Narration prompts, keyed by version. A version is never edited once used: change the text
 * under a new version so stored narratives stay traceable to the exact prompt.
 */

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

const INCIDENT_V1_SYSTEM = [
  'You write a short incident note for network engineers from one JSON incident summary.',
  'Rules:',
  '1. Use only facts that are in the JSON. Do not guess causes or add background.',
  '2. Add no numbers. Every number, ASN, prefix, date and time you write must appear in the JSON. You may write a share between 0 and 1 as a percentage.',
  '3. Write every time in UTC, as HH:MM UTC.',
  '4. Write an ASN as the letters AS followed by the number, with no space.',
  '5. At most three sentences. Plain text only: no lists, no headings, no markdown, no quotes.',
  '6. If impactObserved is false, include the exact words "No impact observed."',
  '7. Do not mention ids (incidentId, campaignId, anchorEventId, sourceId).',
].join('\n');

/** Prompt versions this provider can render: every version the contract lists. */
export const PROMPTS: Record<NarrationPromptVersion, (summary: IncidentSummary) => ChatMessage[]> = {
  'incident-v1': (summary) => [
    { role: 'system', content: INCIDENT_V1_SYSTEM },
    { role: 'user', content: `Incident summary JSON:\n${JSON.stringify(summary)}` },
  ],
};

export class UnknownPromptVersionError extends Error {
  constructor(readonly promptVersion: string) {
    super(`unknown prompt version ${promptVersion}`);
    this.name = 'UnknownPromptVersionError';
  }
}

/** Refuses at run time a version outside the contract list (requests can come from JSON). */
export function buildMessages(summary: IncidentSummary, promptVersion: NarrationPromptVersion): ChatMessage[] {
  const build = Object.hasOwn(PROMPTS, promptVersion) ? PROMPTS[promptVersion] : undefined;
  if (!build) throw new UnknownPromptVersionError(promptVersion);
  return build(summary);
}
