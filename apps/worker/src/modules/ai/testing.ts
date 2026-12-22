import type { IncidentSummary, Narration, NarrationRequest, Narrator } from '@routemon/contracts';
import replies from './test-replies.json';

/**
 * Test support for this module. Synthetic values only; not imported by production code. The
 * scenario data itself is loaded in the test files (fixtures and storage are test-only imports).
 */

/** Plausible model replies for the window-basic incidents, in incident order. */
export const GOOD_REPLIES: readonly string[] = replies.good;
/** A corrupted reply for the first incident: invented time, ASN, prefix and count. */
export const CORRUPTED_REPLY: string = replies.corrupted;

/** Incident id used for the i-th expected incident. */
export const incidentIdOf = (i: number) => `inc:test-${i + 1}`;

/** An expected summary under its test incident id. */
export const withTestId = (summary: IncidentSummary, i: number): IncidentSummary => ({ ...summary, incidentId: incidentIdOf(i) });

/** Narrator that answers from a script: a reply, or an error to throw. */
export class ScriptedNarrator implements Narrator {
  readonly key = 'scripted';
  readonly requests: NarrationRequest[] = [];
  constructor(private readonly reply: (request: NarrationRequest, call: number) => string | Error) {}
  async narrate(request: NarrationRequest): Promise<Narration> {
    this.requests.push(request);
    const r = this.reply(request, this.requests.length);
    if (r instanceof Error) throw r;
    return { text: r, model: request.model, promptVersion: request.promptVersion };
  }
}
