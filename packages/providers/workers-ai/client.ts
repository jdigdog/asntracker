import type { Narration, NarrationRequest, Narrator } from '@routemon/contracts';
import { buildMessages, type ChatMessage } from './prompt';

/**
 * The part of the Workers AI binding this adapter uses. The binding's third argument
 * (AiOptions) accepts an AbortSignal, which cancels the call on timeout.
 */
export interface AiBinding {
  run(model: string, inputs: { messages: ChatMessage[]; max_tokens?: number; temperature?: number }, options?: { signal?: AbortSignal }): Promise<unknown>;
}

export interface WorkersAiOptions {
  /** Upper bound on one model call. */
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_TOKENS = 256;
export const DEFAULT_TEMPERATURE = 0.2;

export class NarratorError extends Error {
  constructor(message: string, override readonly cause?: unknown) {
    super(message);
    this.name = 'NarratorError';
  }
}

/** Text from a text-generation reply: `{response}` (current models) or a bare string. */
export function replyText(reply: unknown): string | null {
  if (typeof reply === 'string') return reply;
  if (reply && typeof reply === 'object') {
    const r = reply as { response?: unknown; result?: { response?: unknown } };
    if (typeof r.response === 'string') return r.response;
    if (r.result && typeof r.result.response === 'string') return r.result.response;
  }
  return null;
}

/** Trims whitespace, wrapping quotes and a leading label the model sometimes adds. */
export function cleanText(text: string): string {
  let t = text.trim();
  t = t.replace(/^(?:incident note|note|summary)\s*:\s*/i, '');
  if (t.length >= 2 && /^["'\u201c]/.test(t) && /["'\u201d]$/.test(t)) t = t.slice(1, -1).trim();
  return t.replace(/\s+/g, ' ');
}

/** Narrator on the Workers AI binding. The model name comes with each request (from settings). */
export class WorkersAiNarrator implements Narrator {
  readonly key = 'workers-ai';
  private readonly timeoutMs: number;
  private readonly maxTokens: number;
  private readonly temperature: number;

  constructor(
    private readonly ai: AiBinding,
    options: WorkersAiOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
  }

  async narrate(request: NarrationRequest): Promise<Narration> {
    const messages = buildMessages(request.summary, request.promptVersion);
    // On timeout the signal aborts the binding call, so no model call outlives the timeout;
    // the race still rejects in case a binding ignores the signal.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new NarratorError(`model call timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
    });
    let reply: unknown;
    try {
      reply = await Promise.race([
        this.ai.run(request.model, { messages, max_tokens: this.maxTokens, temperature: this.temperature }, { signal: controller.signal }),
        timeout,
      ]);
    } catch (e) {
      if (e instanceof NarratorError) throw e;
      throw new NarratorError(`model call failed: ${String(e)}`, e);
    } finally {
      clearTimeout(timer);
    }
    const text = replyText(reply);
    if (text === null) throw new NarratorError('model reply has no text');
    const cleaned = cleanText(text);
    if (cleaned === '') throw new NarratorError('model reply is empty');
    return { text: cleaned, model: request.model, promptVersion: request.promptVersion };
  }
}
