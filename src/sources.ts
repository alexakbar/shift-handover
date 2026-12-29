// One Source model for structured events and prose excerpts, plus shift windowing.

import type { HandoverRequest } from "./contract.js";
import { parseProse } from "./prose.js";
import { cutoff, dateLabel, formatLocalIso, localLabel, parseOffset, parseTimestamp, shiftMorning } from "./time.js";

export type EventStatus = "resolved" | "unresolved" | "pending" | "unknown";

export interface Source {
  id: string;
  kind: "event" | "log";
  text: string;
  shiftMorning: string;
  tonight: boolean;
  /** Sort key: event time, or the end of the night for log excerpts. */
  sortKey: number;
  order: number;
  when: string; // hotel-local label or night label
  timestamp?: string; // events: the supplied timestamp
  epochMs?: number;
  room?: string | null;
  guest?: string | null;
  type?: string | null;
  status?: EventStatus;
  statusRaw?: string | null;
  night?: string;
  /** Script-based guess; the model's translation may refine it. */
  nonLatinScript: boolean;
}

export interface Timeline {
  morningDate: string;
  offsetMinutes: number;
  window: { fromMs: number; toMs: number; from: string; to: string };
  /** Every source on or before the cutoff, in chronological order. */
  sources: Source[];
  tonight: Source[];
  excludedLater: string[];
  proseNights: { shiftMorning: string; label: string; excerpts: number }[];
  undatedProse: boolean;
  warnings: string[];
}

const NON_LATIN = /[Ѐ-ӿ֐-ۿऀ-෿฀-๿ᄀ-ᇿ぀-ヿ㐀-鿿가-힯豈-﫿]/u;

/** True when the text contains letters from a non-Latin script (CJK, Thai, Cyrillic, Arabic, ...). */
export function hasNonLatinScript(text: string): boolean {
  return NON_LATIN.test(text);
}

function normalizeStatus(raw: string | null | undefined): EventStatus {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "resolved" || v === "unresolved" || v === "pending" ? v : "unknown";
}

export function buildTimeline(request: HandoverRequest): Timeline {
  const offset = parseOffset(request.hotel.timezone)!;
  const toMs = cutoff(request.morningDate, offset);
  const fromMs = toMs - 24 * 60 * 60 * 1000;
  const warnings: string[] = [];
  const all: Source[] = [];

  request.events.forEach((e, i) => {
    const epochMs = parseTimestamp(e.timestamp)!;
    const status = normalizeStatus(e.status);
    if (e.status && status === "unknown") {
      warnings.push(`Event ${e.id} has an unrecognised status "${e.status}"; treated as unknown (not resolved).`);
    }
    if (!e.description.trim()) warnings.push(`Event ${e.id} has an empty description.`);
    const morning = shiftMorning(epochMs, offset);
    all.push({
      id: e.id,
      kind: "event",
      text: e.description,
      shiftMorning: morning,
      tonight: morning === request.morningDate,
      sortKey: epochMs,
      order: i,
      when: localLabel(epochMs, offset),
      timestamp: e.timestamp,
      epochMs,
      room: e.room ?? null,
      guest: e.guest ?? null,
      type: e.type ?? null,
      status,
      statusRaw: e.status ?? null,
      nonLatinScript: hasNonLatinScript(e.description),
    });
  });

  const prose = parseProse(request.proseText, request.morningDate);
  warnings.push(...prose.warnings);
  const eventIds = new Set(all.map((s) => s.id));
  for (const x of prose.excerpts) {
    if (eventIds.has(x.id)) {
      warnings.push(`Log excerpt ID ${x.id} collides with an event ID; the excerpt was skipped.`);
      continue;
    }
    // Log excerpts sit at the end of their night, keeping their written order.
    const nightEnd = cutoff(x.shiftMorning, offset);
    all.push({
      id: x.id,
      kind: "log",
      text: x.text,
      shiftMorning: x.shiftMorning,
      tonight: x.shiftMorning === request.morningDate,
      sortKey: nightEnd - 1,
      order: request.events.length + x.order,
      when: x.night,
      night: x.night,
      nonLatinScript: hasNonLatinScript(x.text),
    });
  }

  all.sort((a, b) => a.sortKey - b.sortKey || a.order - b.order);
  const sources = all.filter((s) => s.shiftMorning <= request.morningDate);
  const excludedLater = all.filter((s) => s.shiftMorning > request.morningDate).map((s) => s.id);

  return {
    morningDate: request.morningDate,
    offsetMinutes: offset,
    window: { fromMs, toMs, from: formatLocalIso(fromMs, offset), to: formatLocalIso(toMs, offset) },
    sources,
    tonight: sources.filter((s) => s.tonight),
    excludedLater,
    proseNights: prose.nights,
    undatedProse: prose.undated,
    warnings,
  };
}

/** Shift mornings present in the input, latest first (used by the UI's morning selector). */
export function availableMornings(request: Pick<HandoverRequest, "hotel" | "events" | "proseText">, fallbackReference: string): string[] {
  const offset = parseOffset(request.hotel.timezone);
  if (offset === null) return [];
  const set = new Set<string>();
  for (const e of request.events) {
    const t = parseTimestamp(e.timestamp);
    if (t !== null) set.add(shiftMorning(t, offset));
  }
  // Year-less prose dates resolve against the feed's own latest morning, not the server clock:
  // a May log read in December must not jump to next May.
  const reference = [...set].sort().pop() ?? fallbackReference;
  for (const n of parseProse(request.proseText, reference).nights) set.add(n.shiftMorning);
  return [...set].sort().reverse();
}

/**
 * How a manager would name an entry: "the room 214 entry (Sat 30 May 02:55)" or "a free-text log
 * note from the night ending Thu 28 May 2026". Source IDs stay in the evidence panel.
 */
export function describeSource(s: Source): string {
  if (s.kind === "log") return `a free-text log note from the night ending ${dateLabel(s.shiftMorning)}`;
  return s.room ? `the room ${s.room} entry (${s.when})` : `the entry logged ${s.when}`;
}

export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
