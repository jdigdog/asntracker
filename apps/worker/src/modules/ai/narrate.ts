import { rawKey, type IncidentClosed, type IncidentSummary, type ModuleContext, type NarrativeStatus, type NarrativeUpdate, type Narrator } from '@routemon/contracts';
import { checkGrounding, incidentFacts, incidentRules } from './grounding';
import { templateNarrative } from './template';

/**
 * Event narration. On incident.closed the narrator gets the message's structured summary and
 * nothing else. Its text is stored only when it passes the grounding check; one retry, then the
 * template sentence. With the narrator off, absent or failing, the incident keeps its
 * structured facts and no narrative.
 */

/** Prompt version requested from the narrator. Bump it when the prompt rules change. */
export const NARRATION_PROMPT_VERSION = 'incident-v1';
/** Model calls per incident: the first attempt and one retry. */
const ATTEMPTS = 2;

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
  promptVersion: string;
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
  promptVersion: string;
  status: NarrativeStatus;
  narrative: string | null;
  attempts: Attempt[];
}

export async function narrateIncident(narrator: Narrator, summary: IncidentSummary, model: string): Promise<NarrationOutcome> {
  const facts = incidentFacts(summary);
  const rules = incidentRules(summary);
  const attempts: Attempt[] = [];
  for (let i = 0; i < ATTEMPTS; i++) {
    let text: string;
    let usedModel: string;
    try {
      const n = await narrator.narrate({ summary, promptVersion: NARRATION_PROMPT_VERSION, model });
      text = n.text.trim();
      usedModel = n.model;
    } catch (e) {
      attempts.push({ text: null, model: null, error: String(e), problems: [] });
      break;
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
  const outcome = await narrateIncident(narrator, summary, model);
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
}
