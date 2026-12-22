import {
  rawKey,
  type IncidentClosed,
  type IncidentSummary,
  type ModuleContext,
  type NarrationPromptVersion,
  type NarrativeStatus,
  type NarrativeUpdate,
  type Narrator,
  type Settings,
} from '@routemon/contracts';
import { checkGrounding, incidentFacts, incidentRules } from './grounding';
import { templateNarrative } from './template';

/**
 * Event narration. On incident.closed the narrator gets the message's structured summary and
 * nothing else. Its text is stored only when it passes the grounding check; one retry, then the
 * template sentence. With the narrator off, absent or failing, the incident keeps its
 * structured facts and no narrative.
 *
 * Tuning comes from settings: ai.narrator.attempts (model calls per incident, a thrown error
 * counts as one), ai.narrator.max_chars and ai.narrator.timeout_seconds.
 */

/** Prompt version requested from the narrator (one of NARRATION_PROMPT_VERSIONS). */
export const NARRATION_PROMPT_VERSION: NarrationPromptVersion = 'incident-v1';

export type NarrationTuning = Pick<Settings, 'ai.narrator.attempts' | 'ai.narrator.max_chars' | 'ai.narrator.timeout_seconds'>;

/** Thrown when no attempt got a reply, so the queue delivers the message again. */
export class NarrationUnavailableError extends Error {
  constructor(readonly incidentId: string, readonly errors: string[]) {
    super(`narrator gave no reply for ${incidentId}: ${errors.join('; ')}`);
    this.name = 'NarrationUnavailableError';
  }
}

export interface Attempt {
  text: string | null;
  model: string | null;
  error: string | null;
  problems: string[];
}

export interface NarrationOutcome {
  status: Exclude<NarrativeStatus, 'none'>;
  narrative: string | null;
  model: string;
  promptVersion: NarrationPromptVersion;
  attempts: Attempt[];
}

/** Full record of one narration, kept in the raw store next to the stored narrative. */
export interface NarrationTrace {
  kind: 'narration';
  version: 1;
  incidentId: string;
  at: string;
  messageId: string;
  input: IncidentSummary;
  model: string;
  promptVersion: NarrationPromptVersion;
  status: NarrativeStatus;
  narrative: string | null;
  attempts: Attempt[];
}

/**
 * Bounds one model call by ai.narrator.timeout_seconds. The provider cancels its own call on
 * its timeout; this bound keeps the handler within its budget whatever the provider does.
 */
async function withTimeout<T>(p: Promise<T>, seconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`narrator timed out after ${seconds} s`)), seconds * 1000);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function narrateIncident(narrator: Narrator, summary: IncidentSummary, model: string, tuning: NarrationTuning): Promise<NarrationOutcome> {
  const facts = incidentFacts(summary);
  const rules = incidentRules(summary, tuning['ai.narrator.max_chars']);
  const attempts: Attempt[] = [];
  for (let i = 0; i < tuning['ai.narrator.attempts']; i++) {
    let text: string;
    let usedModel: string;
    try {
      const n = await withTimeout(narrator.narrate({ summary, promptVersion: NARRATION_PROMPT_VERSION, model }), tuning['ai.narrator.timeout_seconds']);
      text = n.text.trim();
      usedModel = n.model;
    } catch (e) {
      // A thrown error uses up an attempt like a rejected reply.
      attempts.push({ text: null, model: null, error: String(e), problems: [] });
      continue;
    }
    const check = checkGrounding(text, facts, rules);
    attempts.push({ text, model: usedModel, error: null, problems: check.problems });
    if (check.ok) return { status: 'generated', narrative: text, model: usedModel, promptVersion: NARRATION_PROMPT_VERSION, attempts };
  }
  // A model that answered but never passed gets the template; one that never answered stores nothing.
  const answered = attempts.some((a) => a.text !== null);
  return answered
    ? { status: 'template', narrative: templateNarrative(summary), model, promptVersion: NARRATION_PROMPT_VERSION, attempts }
    : { status: 'failed', narrative: null, model, promptVersion: NARRATION_PROMPT_VERSION, attempts };
}

/** JSON with sorted keys, to compare a stored input with a new one. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export const narrationKey = (incidentId: string, closedAt: string) => rawKey('narration', closedAt, encodeURIComponent(incidentId));

export async function handleIncidentClosed(message: IncidentClosed, ctx: ModuleContext): Promise<void> {
  const settings = await ctx.settings.all();
  const narrator = ctx.providers.narrator;
  if (!settings['ai.narrator.enabled'] || narrator === null) {
    ctx.log.debug('ai: narration off', { incidentId: message.incidentId, enabled: settings['ai.narrator.enabled'], provider: narrator !== null });
    return;
  }
  const incident = await ctx.repos.incidents.get(message.incidentId);
  if (!incident) {
    ctx.log.warn('ai: closed incident not found', { incidentId: message.incidentId });
    return;
  }
  const summary = message.summary;
  // Idempotent: a repeated delivery of the same summary under the same prompt is done.
  if (
    (incident.narrativeStatus === 'generated' || incident.narrativeStatus === 'template') &&
    incident.promptVersion === NARRATION_PROMPT_VERSION &&
    canonical(incident.narrativeInput) === canonical(summary)
  ) {
    return;
  }

  const model = settings['ai.narrator.model'];
  const outcome = await narrateIncident(narrator, summary, model, settings);
  const update: NarrativeUpdate = {
    narrative: outcome.narrative,
    narrativeStatus: outcome.status,
    narrativeInput: summary,
    narrativeModel: outcome.model,
    promptVersion: outcome.promptVersion,
  };
  await ctx.repos.incidents.setNarrative(incident.id, update);

  const trace: NarrationTrace = {
    kind: 'narration',
    version: 1,
    incidentId: incident.id,
    at: ctx.clock.now().toISOString(),
    messageId: message.id,
    input: summary,
    model: outcome.model,
    promptVersion: outcome.promptVersion,
    status: outcome.status,
    narrative: outcome.narrative,
    attempts: outcome.attempts,
  };
  try {
    await ctx.raw.put(narrationKey(incident.id, summary.closedAt), JSON.stringify(trace), { incidentId: incident.id, status: outcome.status });
  } catch (e) {
    ctx.log.warn('ai: narration trace not stored', { incidentId: incident.id, error: String(e) });
  }

  const fields = { incidentId: incident.id, status: outcome.status, model: outcome.model, attempts: outcome.attempts.length };
  if (outcome.status === 'generated') ctx.log.info('ai: incident narrated', fields);
  else ctx.log.warn('ai: narration fell back', { ...fields, problems: outcome.attempts.flatMap((a) => (a.error ? [a.error] : a.problems)) });

  // No reply at all: the incident shows 'failed' with its facts, and the queue retries the
  // message (a 'failed' narrative is narrated again on redelivery).
  if (outcome.status === 'failed') {
    throw new NarrationUnavailableError(
      incident.id,
      outcome.attempts.flatMap((a) => (a.error ? [a.error] : [])),
    );
  }
}
