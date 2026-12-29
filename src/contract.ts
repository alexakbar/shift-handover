import { z } from "zod";
import { parseDate, parseOffset, parseTimestamp } from "./time.js";

// ---------- Request ----------

export const MAX_EVENTS = 2000;
export const MAX_PROSE_CHARS = 100_000;

export const MAX_DESCRIPTION_CHARS = 4000;
const SHORT = 200;
const nullableString = z.string().max(SHORT).nullable().optional();

// Unknown fields are stripped (accepted and ignored), never passed on.
export const eventSchema = z.object({
  id: z.string().trim().min(1, "must be a non-empty string").max(100),
  timestamp: z
    .string()
    .refine((v) => parseTimestamp(v) !== null, "must be an ISO 8601 timestamp with an offset (Z or ±HH:MM) and a valid calendar date"),
  description: z.string().max(MAX_DESCRIPTION_CHARS),
  type: nullableString,
  room: nullableString,
  guest: nullableString,
  status: nullableString,
});

export const requestSchema = z.object({
  hotel: z.object({
    id: z.string().trim().min(1, "must be a non-empty string").max(100),
    name: z.string().max(SHORT).optional(),
    timezone: z.string().refine((v) => parseOffset(v) !== null, "must be an offset like +08:00"),
  }),
  events: z.array(eventSchema).max(MAX_EVENTS),
  proseText: z.string().max(MAX_PROSE_CHARS),
  morningDate: z.string().refine((v) => parseDate(v) !== null, "must be a valid calendar date YYYY-MM-DD"),
});

export type HandoverRequest = z.infer<typeof requestSchema>;
export type InputEvent = z.infer<typeof eventSchema>;

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ParseResult =
  | { ok: true; request: HandoverRequest; warnings: string[] }
  | { ok: false; issues: ValidationIssue[] };

/**
 * Validates a request body. Event IDs are the citation keys, so identical duplicates are dropped
 * with a warning and conflicting duplicates are rejected.
 */
export function parseRequest(body: unknown): ParseResult {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, issues: [{ path: "", message: "body must be a JSON object" }] };
  }
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
    };
  }
  const request = parsed.data;
  const warnings: string[] = [];
  const seen = new Map<string, { index: number; json: string }>();
  const unique: InputEvent[] = [];
  const issues: ValidationIssue[] = [];
  request.events.forEach((event, index) => {
    const json = JSON.stringify(event);
    const prior = seen.get(event.id);
    if (!prior) {
      seen.set(event.id, { index, json });
      unique.push(event);
    } else if (prior.json === json) {
      warnings.push(`Event ${event.id} appears more than once with identical content; duplicates ignored.`);
    } else {
      issues.push({
        path: `events.${index}.id`,
        message: `duplicate id ${event.id} with different content (first at events.${prior.index})`,
      });
    }
  });
  if (issues.length) return { ok: false, issues };
  return { ok: true, request: { ...request, events: unique }, warnings };
}

// ---------- Response ----------

export const PRIORITIES = ["act", "pending", "fyi"] as const;
export const STATES = ["still_open", "newly_resolved", "new_tonight", "resolved_earlier"] as const;
export const FLAG_TYPES = [
  "contradiction",
  "incomplete",
  "ambiguous_date",
  "unverified_claim",
  "assumption",
  "suspicious_instruction",
  "translated",
  "reopened",
  "unprocessed",
] as const;

export type Priority = (typeof PRIORITIES)[number];
export type ItemState = (typeof STATES)[number];
export type FlagType = (typeof FLAG_TYPES)[number];

export interface Flag {
  type: FlagType;
  note: string;
  refs: string[];
}

export interface Evidence {
  ref: string;
  quote: string;
}

export interface ItemChecks {
  quotesVerified: boolean;
  detailsVerified: boolean;
  resolution: "none" | "accepted" | "rejected";
  textSource: "model" | "source_fallback" | "coverage_fallback";
}

export interface HandoverItem {
  id: string;
  text: string;
  priority: Priority;
  state: ItemState;
  refs: string[];
  flags: Flag[];
  evidence: Evidence[];
  resolvedBy: Evidence | null;
  checks: ItemChecks;
}

export interface SourceView {
  text: string;
  kind: "event" | "log";
  timestamp?: string;
  when: string;
  shiftMorning: string;
  tonight: boolean;
  room?: string | null;
  guest?: string | null;
  type?: string | null;
  status?: string;
  night?: string;
  language?: string;
  translation?: string;
}

export interface HandoverResponse {
  morningDate: string;
  hotel: { id: string; name: string; timezone: string };
  window: { from: string; to: string };
  items: HandoverItem[];
  sources: Record<string, SourceView>;
  notIncluded: { ref: string; reason: string }[];
  warnings: string[];
  meta: {
    requestId: string;
    model: string | null;
    promptVersion: string;
    cached: boolean;
    /** When the model output was produced (for cached responses: the original generation). */
    generatedAt: string;
    /** Request ID of the request that triggered the generation (find its logs with this). */
    generatedBy?: string;
    counts: Record<string, number>;
  };
}
