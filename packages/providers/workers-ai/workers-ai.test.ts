import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { IncidentSummary, NARRATION_PROMPT_VERSIONS, type NarrationPromptVersion, type NarrationRequest } from '@routemon/contracts';
import { loadJson } from '@routemon/contracts/fixtures';
import { describe, expect, it } from 'vitest';
import { NarratorError, PROMPTS, UnknownPromptVersionError, WorkersAiNarrator, buildMessages, cleanText, create, replyText, type AiBinding } from './index';

interface ReplyFixture {
  synthetic: boolean;
  description: string;
  documentedShape: string;
  context: { summary: string | IncidentSummary; promptVersion: string; model: string };
  response: unknown;
  expected: { text: string; model: string; promptVersion: string } | { error: string };
}

const DIR = join(import.meta.dirname, 'fixtures');
const fixtureNames = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
const load = (name: string) => JSON.parse(readFileSync(join(DIR, name), 'utf8')) as ReplyFixture;

/** Resolves "file.json#a/0/b" against the contracts fixtures. */
function summaryOf(ref: string | IncidentSummary): IncidentSummary {
  if (typeof ref !== 'string') return IncidentSummary.parse(ref);
  const [file, pointer] = ref.split('#') as [string, string];
  let node: unknown = loadJson(file);
  for (const part of pointer.split('/').filter(Boolean)) node = (node as Record<string, unknown>)[part];
  return IncidentSummary.parse(node);
}

class FakeAi implements AiBinding {
  readonly calls: { model: string; inputs: Parameters<AiBinding['run']>[1]; options: Parameters<AiBinding['run']>[2] }[] = [];
  constructor(private readonly reply: () => Promise<unknown>) {}
  run(model: string, inputs: Parameters<AiBinding['run']>[1], options?: Parameters<AiBinding['run']>[2]) {
    this.calls.push({ model, inputs, options });
    return this.reply();
  }
}

describe('narrator fixtures', () => {
  it('are synthetic, described and name their documented shape', () => {
    expect(fixtureNames.length).toBeGreaterThan(0);
    for (const name of fixtureNames) {
      const f = load(name);
      expect(f.synthetic, name).toBe(true);
      expect(f.description.length, name).toBeGreaterThan(10);
      expect(() => new URL(f.documentedShape), name).not.toThrow();
      expect(() => summaryOf(f.context.summary), name).not.toThrow();
    }
  });

  for (const name of fixtureNames) {
    it(`maps ${name}`, async () => {
      const f = load(name);
      const ai = new FakeAi(async () => f.response);
      const narrator = new WorkersAiNarrator(ai);
      expect(NARRATION_PROMPT_VERSIONS as readonly string[]).toContain(f.context.promptVersion);
      const promptVersion = f.context.promptVersion as NarrationPromptVersion;
      const request: NarrationRequest = { summary: summaryOf(f.context.summary), promptVersion, model: f.context.model };
      if ('error' in f.expected) {
        await expect(narrator.narrate(request)).rejects.toBeInstanceOf(NarratorError);
      } else {
        expect(await narrator.narrate(request)).toEqual(f.expected);
      }
      expect(ai.calls).toHaveLength(1);
      expect(ai.calls[0]!.model).toBe(f.context.model);
    });
  }
});

describe('WorkersAiNarrator', () => {
  const summary = summaryOf('scenarios/window-basic/expected-incidents.json#incidents/0/summary');

  it('sends only the structured summary, under the prompt of the requested version, to the requested model', async () => {
    const ai = new FakeAi(async () => ({ response: 'ok' }));
    await new WorkersAiNarrator(ai).narrate({ summary, promptVersion: 'incident-v1', model: 'model-from-settings' });
    const call = ai.calls[0]!;
    expect(call.model).toBe('model-from-settings');
    expect(call.inputs.messages.map((m) => m.role)).toEqual(['system', 'user']);
    const user = call.inputs.messages[1]!.content;
    expect(JSON.parse(user.slice(user.indexOf('{')))).toEqual(summary);
    expect(call.inputs.messages[0]!.content).toMatch(/three sentences/);
    expect(call.inputs.messages[0]!.content).toMatch(/No impact observed/);
    expect(call.inputs.messages[0]!.content).toMatch(/UTC/);
  });

  it('implements every prompt version the contract lists', () => {
    expect(Object.keys(PROMPTS).sort()).toEqual([...NARRATION_PROMPT_VERSIONS].sort());
  });

  it('refuses an unknown prompt version without calling the model', async () => {
    const ai = new FakeAi(async () => ({ response: 'ok' }));
    // A request parsed from JSON can carry a version outside the contract type.
    const nope = 'nope' as NarrationPromptVersion;
    await expect(new WorkersAiNarrator(ai).narrate({ summary, promptVersion: nope, model: 'm' })).rejects.toBeInstanceOf(UnknownPromptVersionError);
    expect(ai.calls).toHaveLength(0);
    expect(() => buildMessages(summary, nope)).toThrow(UnknownPromptVersionError);
    expect(() => buildMessages(summary, 'toString' as NarrationPromptVersion)).toThrow(UnknownPromptVersionError);
  });

  it('wraps a failing binding in NarratorError', async () => {
    const ai = new FakeAi(async () => {
      throw new Error('3040: capacity exceeded');
    });
    await expect(new WorkersAiNarrator(ai).narrate({ summary, promptVersion: 'incident-v1', model: 'm' })).rejects.toThrow(/capacity exceeded/);
  });

  it('times out a call that never answers and aborts it', async () => {
    const ai = new FakeAi(() => new Promise(() => {}));
    await expect(new WorkersAiNarrator(ai, { timeoutMs: 5 }).narrate({ summary, promptVersion: 'incident-v1', model: 'm' })).rejects.toThrow(/timed out/);
    expect(ai.calls[0]!.options?.signal?.aborted).toBe(true);
  });

  it('does not abort a call that answers in time', async () => {
    const ai = new FakeAi(async () => ({ response: 'ok' }));
    await new WorkersAiNarrator(ai).narrate({ summary, promptVersion: 'incident-v1', model: 'm' });
    expect(ai.calls[0]!.options?.signal?.aborted).toBe(false);
  });

  it('reads both reply shapes and cleans labels and quotes', () => {
    expect(replyText({ response: 'a' })).toBe('a');
    expect(replyText({ result: { response: 'b' } })).toBe('b');
    expect(replyText('c')).toBe('c');
    expect(replyText({})).toBeNull();
    expect(cleanText('Summary: "One.\n Two."')).toBe('One. Two.');
  });
});

describe('create', () => {
  it('is null without the AI binding and a narrator with it', () => {
    expect(create({})).toBeNull();
    expect(create({ AI: {} })).toBeNull();
    const n = create({ AI: { run: async () => ({ response: 'x' }) } });
    expect(n?.key).toBe('workers-ai');
  });
});
