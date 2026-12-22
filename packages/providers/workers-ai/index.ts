import type { Narrator } from '@routemon/contracts';
import { WorkersAiNarrator, type AiBinding } from './client';

export {
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
  DEFAULT_TIMEOUT_MS,
  NarratorError,
  WorkersAiNarrator,
  cleanText,
  replyText,
  type AiBinding,
  type WorkersAiOptions,
} from './client';
export { PROMPTS, UnknownPromptVersionError, buildMessages, type ChatMessage } from './prompt';

/** Worker binding name of the AI service (wrangler.toml `[ai] binding`). */
export const AI_BINDING = 'AI';

/**
 * Builds the narrator from the Worker environment. Null when the AI binding is absent, so a
 * deployment without it narrates nothing instead of failing. Whether narration runs at all,
 * and with which model, is decided by settings (ai.narrator.enabled, ai.narrator.model).
 */
export function create(env: Record<string, unknown>): Narrator | null {
  const ai = env[AI_BINDING] as Partial<AiBinding> | undefined;
  if (!ai || typeof ai.run !== 'function') return null;
  return new WorkersAiNarrator(ai as AiBinding);
}
