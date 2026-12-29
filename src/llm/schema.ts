import { z } from "zod";

// What the model returns. Kept flat and simple so it maps cleanly onto structured-output JSON
// schema. Everything here is a claim to be verified by the guard, never trusted as-is.

export const MODEL_FLAG_TYPES = [
  "contradiction",
  "incomplete",
  "ambiguous_date",
  "unverified_claim",
  "assumption",
  "suspicious_instruction",
] as const;

const quote = z.object({
  ref: z.string().describe("Source ID the quote comes from"),
  quote: z.string().describe("Verbatim text copied character for character from that source's original text"),
});

export const threadSchema = z.object({
  refs: z.array(z.string()).describe("Every source ID this issue relies on, across all nights"),
  text: z.string().describe("At most ~35 words, plain English, action first for act/pending"),
  priority: z.enum(["act", "pending", "fyi"]),
  resolvedBy: quote.nullable().describe("Only when a source explicitly says the issue was fixed/resolved/settled"),
  evidence: z.array(quote).describe("Verbatim quotes supporting each fact in text"),
  flags: z.array(
    z.object({
      type: z.enum(MODEL_FLAG_TYPES),
      note: z.string().describe("Short English explanation"),
      refs: z.array(z.string()),
    }),
  ),
});

export const modelOutputSchema = z.object({
  threads: z.array(threadSchema),
  notIncluded: z.array(z.object({ ref: z.string(), reason: z.string() })),
  translations: z.array(
    z.object({
      ref: z.string(),
      language: z.string().describe("ISO 639-1 code of the original text, e.g. zh"),
      english: z.string().describe("Faithful English translation of the whole source text"),
    }),
  ),
});

export type ModelOutput = z.infer<typeof modelOutputSchema>;
export type ModelThread = z.infer<typeof threadSchema>;
