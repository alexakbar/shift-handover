// Deterministic generator for tests and the Playwright server (HANDOVER_GENERATOR=fake).
// Generic, not tied to the sample: one thread per open source, built only from verbatim text,
// so it always passes the guard. Never used in production.

import type { Logger } from "../logger.js";
import type { GenerationInput, GenerationResult, ThreadGenerator } from "./client.js";
import type { ModelOutput } from "./schema.js";

interface Parsed {
  id: string;
  kind: string;
  tonight: boolean;
  status?: string;
  text: string;
}

export function sourcesFromPrompt(user: string): Parsed[] {
  const tag = /<(sources-[0-9a-f]{8})>/.exec(user)?.[1];
  if (!tag) return [];
  const open = `\n<${tag}>\n`;
  const body = user.slice(user.indexOf(open) + open.length, user.indexOf(`\n</${tag}>`));
  return body
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Parsed);
}

function firstSentence(text: string): string {
  const m = /^[^.!?。！？\n]{3,160}/.exec(text.trim());
  return (m ? m[0] : text.trim().slice(0, 160)).trim();
}

export function fakeOutput(user: string): ModelOutput {
  const out: ModelOutput = { threads: [], notIncluded: [], translations: [] };
  for (const s of sourcesFromPrompt(user)) {
    const open = s.kind === "log" || s.status !== "resolved";
    if (!s.tonight && !open) {
      out.notIncluded.push({ ref: s.id, reason: "Resolved on an earlier night; no follow-up recorded." });
      continue;
    }
    const quote = firstSentence(s.text);
    if (!quote) continue;
    out.threads.push({
      refs: [s.id],
      text: s.status === "resolved" ? `Resolved: ${quote}` : `Follow up: ${quote}`,
      priority: s.status === "resolved" ? "fyi" : s.tonight ? "act" : "pending",
      resolvedBy: null,
      evidence: [{ ref: s.id, quote }],
      flags: [],
    });
    if (/[㐀-鿿]/.test(s.text)) out.translations.push({ ref: s.id, language: "zh", english: "[fake translation for tests]" });
  }
  return out;
}

export class FakeGenerator implements ThreadGenerator {
  readonly model = "fake";
  readonly effort = null;
  calls = 0;

  constructor(private readonly impl: (input: GenerationInput) => Promise<ModelOutput> | ModelOutput = (i) => fakeOutput(i.user)) {}

  async generate(input: GenerationInput, _log: Logger): Promise<GenerationResult> {
    this.calls++;
    const output = await this.impl(input);
    return { output, model: this.model, usage: { inputTokens: 0, outputTokens: 0 }, latencyMs: 0, stopReason: "end_turn", attempts: 1 };
  }
}
