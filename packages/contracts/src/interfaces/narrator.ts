import type { IncidentSummary } from '../domain/incident';

export interface NarrationRequest {
  summary: IncidentSummary;
  promptVersion: string;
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
