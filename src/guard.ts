// Deterministic verification of model output. The model proposes threads; this module decides what
// the manager sees: which citations stand, which quotes are real, whether numbers and names are
// supported, whether a resolution counts, the state of every item, and that nothing was dropped.

import type { Evidence, Flag, FlagType, HandoverItem, ItemState, Priority } from "./contract.js";
import type { Logger } from "./logger.js";
import type { ModelOutput, ModelThread } from "./llm/schema.js";
import { capitalize, describeSource, type Source, type Timeline } from "./sources.js";
import { dateLabel } from "./time.js";

export interface Translation {
  language: string;
  english: string;
}

export interface GuardResult {
  items: HandoverItem[];
  notIncluded: { ref: string; reason: string }[];
  translations: Map<string, Translation>;
  warnings: string[];
  counts: Record<string, number>;
}

const HEDGES = [
  /\bassum(e|ed|ing)\b/i,
  /\bprobably\b/i,
  /\bmaybe\b/i,
  /\bmight\b/i,
  /\bi think\b/i,
  /\bseems?\b/i,
  /\bapparently\b/i,
  /\bhopefully\b/i,
  /\bsupposedly\b/i,
  /应该|可能|好像|大概|也许|應該|好像/,
];

const PRIORITY_ORDER: Record<Priority, number> = { act: 0, pending: 1, fyi: 2 };

/** NFKC, unified quotes/dashes, collapsed whitespace, case-folded. Applied to both sides. */
export function normalizeForMatch(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function quoteMatches(quote: string, sourceText: string): boolean {
  const q = normalizeForMatch(quote).replace(/^["'\s]+|["'\s.…]+$/g, "");
  return q.length >= 3 && normalizeForMatch(sourceText).includes(q);
}

/** Number tokens: 309, 100, 1,000 -> 1000, 00:45, 2.5. */
export function numberTokens(text: string): string[] {
  return [...text.matchAll(/\d[\d,]*(?:[.:]\d+)?/g)].map((m) => m[0].replace(/,(?=\d{3}\b)/g, "").replace(/[,]+$/, ""));
}

function hasNumber(corpus: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?<![\\d])${escaped}(?![\\d])`).test(corpus)) return true;
  // "07:00" written as "7:00", or "0045" style variations are not accepted; a leading zero is.
  const stripped = token.replace(/^0+(?=\d)/, "");
  return stripped !== token && new RegExp(`(?<![\\d])0*${stripped.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\d])`).test(corpus);
}

function sourceCorpus(s: Source, translation?: Translation): string {
  // Translations are model output, so they never count as support for a number.
  void translation;
  return [s.text, s.when, s.night, s.room, s.guest, s.type, dateLabel(s.shiftMorning)]
    .filter(Boolean)
    .join(" \n ")
    .replace(/(\d),(?=\d{3}\b)/g, "$1");
}

function isHedged(text: string): boolean {
  return HEDGES.some((h) => h.test(text));
}

/**
 * A resolving event must plausibly belong to the thread: when it names a room and the thread's
 * other sources name rooms, one must match. Stops an unrelated "resolved" event (e.g. another
 * room's deposit) from closing a thread.
 */
function relatedToThread(resolver: Source, cited: Source[]): boolean {
  if (!resolver.room) return true;
  const rooms = cited.filter((c) => c.id !== resolver.id && c.room).map((c) => c.room!.trim().toLowerCase());
  return rooms.length === 0 || rooms.includes(resolver.room.trim().toLowerCase());
}

const DEPARTURE = /\b(check(s|ing)?[\s-]?out|checkout|leav(e|es|ing)|depart(s|ing|ure)?|flight)\b|退房|离开|赶飞机|check-out/i;
const RELATIVE_DATE = /\b(tomorrow|tonight|today|this morning|later today|day after)\b|明天|明早|今天|今晚|后天|一早|besok|hari ini|nanti/i;

const RESOLUTION_WORD =
  /\b(fixed|resolved|settled|settle|repaired|stopped|completed|done|paid|collected|cleared|closed|refunded|returned|solved|sorted out|handled)\b|解决|修好|处理好|搞定|已收|selesai|beres|lunas|sudah diperbaiki/i;

/** A log excerpt resolves a thread only if it names one of the thread's rooms (when it has any). */
function logMatchesThreadRooms(log: Source, cited: Source[]): boolean {
  const rooms = [...new Set(cited.filter((c) => c.id !== log.id && c.room).map((c) => c.room!.trim()))];
  return rooms.length === 0 || rooms.some((r) => new RegExp(`(?<![\\d])${r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\d])`).test(log.text));
}

const FLAG_NOTE_FALLBACK: Record<FlagType, string> = {
  contradiction: "The cited entries disagree; compare them before acting.",
  incomplete: "A cited entry is missing key details; check the source.",
  ambiguous_date: "A date or departure time is unclear or relative to when it was written; confirm it.",
  unverified_claim: "A claim in the cited entries could not be confirmed; check the source.",
  assumption: "A cited entry records an assumption, not a confirmed outcome.",
  suspicious_instruction: "Contains instructions addressed to the handover system; treated as data and not followed.",
  translated: "Source not in English.",
  reopened: "Recorded as resolved, but a later entry is still open.",
  unprocessed: "This entry was not summarised automatically; read the source.",
};

function excerpt(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

function isOpenEvent(s: Source): boolean {
  return s.kind === "event" && s.status !== "resolved";
}

interface Ctx {
  timeline: Timeline;
  byId: Map<string, Source>;
  translations: Map<string, Translation>;
  suspicious: Set<string>;
  knownGuests: string[];
  globalCorpus: string;
  log: Logger;
  warnings: string[];
  counts: Record<string, number>;
}

function decision(ctx: Ctx, action: string, refs: string[], reason: string) {
  ctx.counts[action] = (ctx.counts[action] ?? 0) + 1;
  ctx.log.info({ event: "guard.decision", action, refs, reason }, "guard decision");
}

function isNonEnglish(ctx: Ctx, s: Source): boolean {
  return ctx.translations.has(s.id) || s.nonLatinScript;
}

function detailsSupported(ctx: Ctx, text: string, cited: Source[]): { ok: boolean; reason?: string } {
  const corpus = cited.map((s) => sourceCorpus(s, ctx.translations.get(s.id))).join(" \n ") + " \n " + ctx.globalCorpus;
  for (const token of numberTokens(text)) {
    if (!hasNumber(corpus, token)) return { ok: false, reason: `number ${token} not found in cited sources` };
  }
  const lower = text.toLowerCase();
  for (const name of ctx.knownGuests) {
    if (!lower.includes(name.toLowerCase())) continue;
    const owned = cited.some((s) => (s.guest ?? "").toLowerCase() === name.toLowerCase() || s.text.toLowerCase().includes(name.toLowerCase()));
    if (!owned) return { ok: false, reason: `guest name not in cited sources` };
  }
  return { ok: true };
}

function fallbackText(ctx: Ctx, evidence: Evidence[], cited: Source[]): string {
  const first = evidence[0];
  if (first) {
    const s = ctx.byId.get(first.ref)!;
    const t = ctx.translations.get(s.id);
    if (isNonEnglish(ctx, s) && t) return `Check the original entry (machine translation): ${t.english}`;
    return `Check the original entry: "${first.quote}"`;
  }
  const s = cited[0]!;
  return `Check ${describeSource(s)}; the summary could not be verified.`;
}

function computeState(ctx: Ctx, cited: Source[], resolver: Source | null): ItemState {
  const firstSeen = cited.reduce((min, s) => (s.shiftMorning < min ? s.shiftMorning : min), cited[0]!.shiftMorning);
  if (firstSeen === ctx.timeline.morningDate) return "new_tonight";
  if (resolver) return resolver.tonight ? "newly_resolved" : "resolved_earlier";
  return "still_open";
}

function verifyThread(ctx: Ctx, thread: ModelThread, index: number): HandoverItem | null {
  const itemId = `item-${index + 1}`;
  // 1. Refs: only sources inside the window survive.
  const refs: string[] = [];
  for (const ref of thread.refs) {
    if (!ctx.byId.has(ref)) decision(ctx, "ref_dropped", [ref], "ref not in window");
    else if (!refs.includes(ref)) refs.push(ref);
  }

  // 2. Quotes must be substrings of the original source text.
  const evidence: Evidence[] = [];
  let rejectedQuotes = 0;
  for (const e of thread.evidence) {
    const s = ctx.byId.get(e.ref);
    if (s && quoteMatches(e.quote, s.text)) {
      evidence.push({ ref: e.ref, quote: e.quote });
      if (!refs.includes(e.ref)) refs.push(e.ref);
    } else {
      rejectedQuotes++;
      decision(ctx, "quote_rejected", [e.ref], s ? "quote not found in source" : "quote cites unknown source");
    }
  }

  if (!refs.length) {
    decision(ctx, "item_dropped", thread.refs, "no valid refs");
    return null;
  }
  const cited = refs.map((r) => ctx.byId.get(r)!).sort((a, b) => a.sortKey - b.sortKey || a.order - b.order);

  // 4. Resolution.
  let resolver: Source | null = null;
  let resolution: "none" | "accepted" | "rejected" = "none";
  let resolvedBy: Evidence | null = null;
  if (thread.resolvedBy) {
    const s = ctx.byId.get(thread.resolvedBy.ref);
    let ok = false;
    let reason = "";
    if (!s) reason = "resolving source not in window";
    else if (s.kind === "event") {
      ok = s.status === "resolved" && relatedToThread(s, [...cited, s]);
      reason = ok ? "" : s.status !== "resolved" ? `event status is ${s.status}` : "resolving event is for a different room";
    } else {
      const quoted = quoteMatches(thread.resolvedBy.quote, s.text);
      const t = ctx.translations.get(s.id);
      const q = thread.resolvedBy.quote;
      const explicit = normalizeForMatch(q).length >= 12 && RESOLUTION_WORD.test(q);
      const hedged = isHedged(q) || isHedged(s.text) || !!(t && isHedged(t.english));
      const related = logMatchesThreadRooms(s, [...cited, s]);
      ok = quoted && explicit && !hedged && related;
      reason = ok
        ? ""
        : !quoted
          ? "resolution quote not found in source"
          : !explicit
            ? "quote does not state a resolution"
            : hedged
              ? "resolution is hedged"
              : "log does not name the thread's room";
    }
    if (ok && s) {
      resolver = s;
      resolution = "accepted";
      resolvedBy = { ref: s.id, quote: thread.resolvedBy.quote };
      if (!refs.includes(s.id)) {
        refs.push(s.id);
        cited.push(s);
        cited.sort((a, b) => a.sortKey - b.sortKey || a.order - b.order);
      }
    } else {
      resolution = "rejected";
      decision(ctx, "resolution_rejected", [thread.resolvedBy.ref], reason);
    }
  } else {
    const latest = cited[cited.length - 1]!;
    if (latest.kind === "event" && latest.status === "resolved") {
      if (relatedToThread(latest, cited)) {
        resolver = latest;
        resolution = "accepted";
      } else {
        decision(ctx, "resolution_rejected", [latest.id], "latest resolved event is for a different room");
      }
    }
  }

  const flags: Flag[] = [];
  const addFlag = (type: FlagType, note: string, flagRefs: string[]) => {
    if (!flags.some((f) => f.type === type)) flags.push({ type, note, refs: flagRefs });
  };

  // A later open event reopens a resolved thread.
  if (resolver) {
    const r = resolver;
    const later = cited.filter(
      (s) =>
        s.id !== r.id &&
        isOpenEvent(s) &&
        (r.kind === "log" ? s.shiftMorning >= r.shiftMorning : s.sortKey > r.sortKey || (s.sortKey === r.sortKey && s.order > r.order)),
    );
    if (later.length) {
      decision(ctx, "reopened", [resolver.id, ...later.map((s) => s.id)], "later open event after resolution");
      addFlag("reopened", `Recorded as resolved (${resolver.when}), but a later entry is still open.`, [resolver.id, ...later.map((s) => s.id)]);
      resolver = null;
      resolution = "rejected";
      resolvedBy = null;
    }
  }

  // 3. Details: numbers and guest names in the text must come from the cited sources.
  let text = thread.text.trim();
  let textSource: HandoverItem["checks"]["textSource"] = "model";
  const details = text ? detailsSupported(ctx, text, cited) : { ok: false, reason: "empty text" };
  const detailsVerified = details.ok && evidence.length > 0;
  if (!detailsVerified) {
    const reason = details.ok ? "no verified quote supports the text" : details.reason!;
    decision(ctx, "text_replaced", refs, reason);
    text = fallbackText(ctx, evidence, cited);
    textSource = "source_fallback";
  }

  // 7. Flags: model flags limited to the thread's refs, plus code-derived ones.
  for (const f of thread.flags) {
    const flagRefs = f.refs.filter((r) => refs.includes(r));
    let note = f.note.trim();
    const noteCheck = detailsSupported(ctx, note, cited);
    if (!note || !noteCheck.ok) {
      decision(ctx, "flag_note_replaced", flagRefs.length ? flagRefs : refs, noteCheck.reason ?? "empty note");
      const whens = (flagRefs.length ? flagRefs : refs).map((r) => ctx.byId.get(r)!.when);
      note = `${FLAG_NOTE_FALLBACK[f.type]} See the ${whens.length === 1 ? "entry" : "entries"} from ${whens.join(" and ")}.`;
    }
    addFlag(f.type, note, flagRefs.length ? flagRefs : refs);
  }
  // Backstop: a departure stated relative to when it was written ("leaving tomorrow") is always
  // flagged, whether or not the model noticed.
  const relative = cited.filter((s) => DEPARTURE.test(s.text) && RELATIVE_DATE.test(s.text));
  if (relative.length && !flags.some((f) => f.type === "ambiguous_date")) {
    decision(ctx, "flag_added", relative.map((s) => s.id), "relative departure date");
    addFlag(
      "ambiguous_date",
      `Departure is given relative to when the entry was written (${relative.map((s) => s.when).join("; ")}); confirm the actual date.`,
      relative.map((s) => s.id),
    );
  }
  const foreign = cited.filter((s) => isNonEnglish(ctx, s));
  if (foreign.length) {
    addFlag("translated", "Source not in English; the original is kept and any English rendering is a machine translation.", foreign.map((s) => s.id));
  }
  const suspicious = cited.filter((s) => ctx.suspicious.has(s.id));
  if (suspicious.length) {
    addFlag("suspicious_instruction", "Contains instructions addressed to the handover system; treated as data and not followed.", suspicious.map((s) => s.id));
  }

  // 5. State. 6. Priority.
  const state = computeState(ctx, cited, resolver);
  let priority: Priority = thread.priority;
  if (resolver && priority !== "fyi") {
    decision(ctx, "priority_adjusted", refs, "resolved items are fyi");
    priority = "fyi";
  }
  if (!resolver && priority === "fyi" && cited.some((s) => s.tonight && isOpenEvent(s))) {
    decision(ctx, "priority_adjusted", refs, "open entry from tonight is at least pending");
    priority = "pending";
  }
  if ((suspicious.length || flags.some((f) => f.type === "suspicious_instruction")) && priority === "fyi") {
    decision(ctx, "priority_adjusted", refs, "suspicious source is at least pending");
    priority = "pending";
  }

  return {
    id: itemId,
    text,
    priority,
    state,
    refs,
    flags,
    evidence,
    resolvedBy,
    checks: {
      quotesVerified: evidence.length > 0 && rejectedQuotes === 0,
      detailsVerified,
      resolution,
      textSource,
    },
  };
}

export function runGuard(timeline: Timeline, output: ModelOutput, suspicious: Set<string>, log: Logger): GuardResult {
  const byId = new Map(timeline.sources.map((s) => [s.id, s]));
  const translations = new Map<string, Translation>();
  for (const t of output.translations) {
    if (byId.has(t.ref) && t.english.trim() && !/^en\b/i.test(t.language)) {
      translations.set(t.ref, { language: t.language.toLowerCase(), english: t.english.trim() });
    }
  }
  const knownGuests = [...new Set(timeline.sources.map((s) => s.guest).filter((g): g is string => !!g && g.trim().length > 2))];
  const ctx: Ctx = {
    timeline,
    byId,
    translations,
    suspicious,
    knownGuests,
    // The handover morning and shift end may be mentioned in any item.
    globalCorpus: [timeline.window.from, timeline.window.to, dateLabel(timeline.morningDate), "07:00"].join(" "),
    log,
    warnings: [],
    counts: {},
  };

  const items: HandoverItem[] = [];
  output.threads.forEach((thread, i) => {
    const item = verifyThread(ctx, thread, i);
    if (item) items.push(item);
  });

  // 8. Coverage: every windowed source is cited or explained.
  // Tonight's entries and suspicious ones must be quoted by the item that claims them (so a tonight
  // safety event cannot hide inside an unrelated item). Earlier entries may be cited as thread
  // context without a quote; requiring one created duplicate "still open" cards for resolved issues.
  const mustReport = (s: Source) => s.tonight || suspicious.has(s.id);
  const cited = new Set<string>();
  for (const item of items) {
    for (const ref of item.refs) {
      const s = byId.get(ref)!;
      const quoted = item.evidence.some((e) => e.ref === ref) || item.resolvedBy?.ref === ref;
      if (!mustReport(s) || quoted) cited.add(ref);
      else decision(ctx, "coverage_unquoted", [ref], "entry that must be reported is cited without a verified quote");
    }
  }
  const notIncluded: { ref: string; reason: string }[] = [];
  for (const n of output.notIncluded) {
    const s = byId.get(n.ref);
    if (!s || cited.has(n.ref) || notIncluded.some((x) => x.ref === n.ref)) continue;
    const loggedDetail = s.kind === "log" && /\d/.test(s.text);
    const blocked = s.tonight || isOpenEvent(s) || suspicious.has(s.id) || loggedDetail || !n.reason.trim();
    if (blocked) {
      decision(
        ctx,
        "not_included_rejected",
        [s.id],
        s.tonight ? "tonight entry" : isOpenEvent(s) ? "open event" : suspicious.has(s.id) ? "suspicious entry" : loggedDetail ? "log excerpt with details is not filler" : "no reason",
      );
      continue;
    }
    notIncluded.push({ ref: s.id, reason: n.reason.trim() });
  }
  const explained = new Set(notIncluded.map((n) => n.ref));
  const fallbackIds: string[] = [];
  for (const s of timeline.sources) {
    if (cited.has(s.id) || explained.has(s.id)) continue;
    fallbackIds.push(s.id);
    decision(ctx, "coverage_fallback", [s.id], "source neither cited nor validly excluded");
    const open = s.tonight || s.kind === "log" || isOpenEvent(s);
    const flags: Flag[] = [{ type: "unprocessed", note: "This entry was not summarised automatically; read the source.", refs: [s.id] }];
    if (isNonEnglish(ctx, s)) flags.push({ type: "translated", note: "Source not in English.", refs: [s.id] });
    if (suspicious.has(s.id)) flags.push({ type: "suspicious_instruction", note: "Contains instructions addressed to the handover system; treated as data and not followed.", refs: [s.id] });
    const resolved = s.kind === "event" && s.status === "resolved";
    items.push({
      id: `item-${items.length + 1}`,
      text: isNonEnglish(ctx, s)
        ? `Not summarised automatically — read ${describeSource(s)} (not in English) in the evidence.`
        : `Not summarised automatically — read the original entry: "${excerpt(s.text)}"`,
      priority: open || suspicious.has(s.id) ? "pending" : "fyi",
      state: s.tonight ? "new_tonight" : resolved ? "resolved_earlier" : "still_open",
      refs: [s.id],
      flags,
      evidence: [],
      resolvedBy: null,
      checks: { quotesVerified: false, detailsVerified: false, resolution: resolved ? "accepted" : "none", textSource: "coverage_fallback" },
    });
  }

  // 9. Sort act -> pending -> fyi, stable within a priority; renumber.
  items.sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]);
  items.forEach((item, i) => (item.id = `item-${i + 1}`));

  // 10. Warnings.
  const replaced = items.filter((i) => i.checks.textSource === "source_fallback");
  if (replaced.length) {
    ctx.warnings.push(
      `${replaced.length} item(s) could not be verified against the sources and show the original entry text instead (marked "Summary not verified").`,
    );
  }
  if (fallbackIds.length) {
    const one = fallbackIds.length === 1;
    ctx.warnings.push(
      `${fallbackIds.length} entr${one ? "y was" : "ies were"} not summarised automatically; ${one ? "it is" : "they are"} listed with the original text for manual review. [${fallbackIds.join(", ")}]`,
    );
  }
  const dropped = ctx.counts.item_dropped ?? 0;
  if (dropped) ctx.warnings.push(`${dropped} generated item(s) cited no valid source and were discarded.`);
  // One line that says what kind of doubt there is, instead of a bare count.
  const kinds: [FlagType, string, string][] = [
    ["contradiction", "contradictory", "contradictory"],
    ["incomplete", "incomplete", "incomplete"],
    ["ambiguous_date", "with an unclear date", "with unclear dates"],
    ["unverified_claim", "with an unverified claim", "with unverified claims"],
    ["assumption", "based on a staff assumption", "based on staff assumptions"],
    ["reopened", "reopened", "reopened"],
  ];
  const parts = kinds
    .map(([type, one, many]) => [items.filter((i) => i.flags.some((f) => f.type === type)).length, one, many] as const)
    .filter(([n]) => n > 0)
    .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
  if (parts.length) ctx.warnings.push(`Check before acting — items flagged: ${parts.join(", ")}.`);
  // The detector only knows English phrasings; an instruction the model flagged in another language
  // is surfaced the same way, so the manager is warned either way.
  const modelFlagged = new Set(
    items.flatMap((i) => i.flags.filter((f) => f.type === "suspicious_instruction").flatMap((f) => f.refs)).filter((r) => !suspicious.has(r)),
  );
  for (const id of modelFlagged) {
    decision(ctx, "model_flagged_instruction", [id], "model flagged instruction-like content the detector missed");
    ctx.warnings.push(`${capitalize(describeSource(byId.get(id)!))} was flagged as containing instructions addressed to the handover system; treated as data and not followed. [${id}]`);
  }
  for (const s of timeline.sources) {
    if (isNonEnglish(ctx, s) && !translations.has(s.id) && cited.has(s.id)) {
      ctx.warnings.push(`${capitalize(describeSource(s))} does not appear to be in English and no translation was produced. [${s.id}]`);
    }
  }

  return { items, notIncluded, translations, warnings: ctx.warnings, counts: ctx.counts };
}
