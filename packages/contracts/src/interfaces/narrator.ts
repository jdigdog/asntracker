import type { IncidentSummary } from '../domain/incident';

/** Prompt versions the narrator provider implements and the ai module may request. */
export const NARRATION_PROMPT_VERSIONS = ['incident-v1'] as const;
export type NarrationPromptVersion = (typeof NARRATION_PROMPT_VERSIONS)[number];

export interface NarrationRequest {
  summary: IncidentSummary;
  promptVersion: NarrationPromptVersion;
  /** Model name from settings (ai.narrator.model). */
  model: string;
}

export interface Narration {
  text: string;
  model: string;
  promptVersion: string;
}

/** Turns a structured incident summary into text. Never sees raw data. */
export interface Narrator {
  readonly key: string;
  narrate(request: NarrationRequest): Promise<Narration>;
}
