// Orchestration: timeline -> injection scan -> cache -> model -> guard -> response, with logs.

import { createHash } from "node:crypto";
import type { HandoverRequest, HandoverResponse, SourceView } from "./contract.js";
import { DailyBudget, LruCache } from "./cache.js";
import { runGuard, type Translation } from "./guard.js";
import { injectionWarning, looksLikeInstruction } from "./injection.js";
import type { ThreadGenerator } from "./llm/client.js";
import type { ModelOutput } from "./llm/schema.js";
import { buildUserPrompt, PROMPT_VERSION, SYSTEM_PROMPT } from "./llm/prompt.js";
import type { Logger } from "./logger.js";
import { buildTimeline, type Source, type Timeline } from "./sources.js";
import { dateLabel, formatOffset } from "./time.js";

export const EMPTY_FEED_WARNING = "No input received; verify the feed.";

export class BudgetExceededError extends Error {
  constructor() {
    super("daily uncached generation budget reached");
    this.name = "BudgetExceededError";
  }
}

export interface HandoverDeps {
  generator: ThreadGenerator;
  cache: LruCache<CachedGeneration> | null;
  budget: DailyBudget;
  /** Generations in progress, so concurrent identical requests share one model call. */
  inflight?: Map<string, Promise<CachedGeneration>>;
}

export interface CachedGeneration {
  output: ModelOutput;
  model: string;
  generatedAt: string;
  requestId: string;
}

export interface HandoverOptions {
  requestId: string;
  bypassCache: boolean;
  inputWarnings: string[];
  log: Logger;
  clientIp?: string;
}

function cacheKey(deps: HandoverDeps, req: HandoverRequest, timeline: Timeline): string {
  const sources = [...timeline.sources]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((s) => [s.id, s.kind, s.text, s.timestamp ?? s.night, s.room, s.guest, s.type, s.status]);
  return createHash("sha256")
    .update(
      JSON.stringify([PROMPT_VERSION, deps.generator.model, deps.generator.effort, req.morningDate, req.hotel.id, req.hotel.name ?? "", req.hotel.timezone, sources]),
    )
    .digest("hex");
}

function sourceView(s: Source, translation: Translation | undefined): SourceView {
  const base: SourceView = { text: s.text, kind: s.kind, when: s.when, shiftMorning: s.shiftMorning, tonight: s.tonight };
  if (s.kind === "event") {
    Object.assign(base, { timestamp: s.timestamp, room: s.room, guest: s.guest, type: s.type, status: s.status });
  } else {
    base.night = s.night;
  }
  base.language = translation?.language ?? (s.nonLatinScript ? "und" : "en");
  if (translation) base.translation = translation.english;
  return base;
}

function baseResponse(req: HandoverRequest, timeline: Timeline | null, requestId: string): HandoverResponse {
  return {
    morningDate: req.morningDate,
    hotel: { id: req.hotel.id, name: req.hotel.name || req.hotel.id, timezone: req.hotel.timezone },
    window: timeline ? { from: timeline.window.from, to: timeline.window.to } : { from: "", to: "" },
    items: [],
    sources: {},
    notIncluded: [],
    warnings: [],
    meta: { requestId, model: null, promptVersion: PROMPT_VERSION, cached: false, generatedAt: new Date().toISOString(), counts: {} },
  };
}

export async function generateHandover(req: HandoverRequest, deps: HandoverDeps, opts: HandoverOptions): Promise<HandoverResponse> {
  const { log } = opts;
  const started = Date.now();
  log.info({ event: "handover.request", events: req.events.length, proseLength: req.proseText.length }, "handover request");

  // Empty feed: say so, never "all clear", and do not spend a model call.
  if (req.events.length === 0 && !req.proseText.trim()) {
    const res = baseResponse(req, buildTimeline(req), opts.requestId);
    res.warnings = [EMPTY_FEED_WARNING];
    log.info({ event: "handover.response", items: 0, warnings: 1, empty: true, durationMs: Date.now() - started }, "empty feed");
    return res;
  }

  const timeline = buildTimeline(req);
  log.info(
    {
      event: "handover.window",
      from: timeline.window.from,
      to: timeline.window.to,
      inWindow: timeline.sources.length,
      tonight: timeline.tonight.length,
      excludedLater: timeline.excludedLater,
      proseNights: timeline.proseNights.map((n) => n.shiftMorning),
      undatedProse: timeline.undatedProse,
    },
    "window built",
  );

  const res = baseResponse(req, timeline, opts.requestId);
  const warnings = [...opts.inputWarnings, ...timeline.warnings];

  if (timeline.sources.length === 0) {
    res.warnings = [
      ...warnings,
      `No entries on or before the end of the shift (${timeline.window.to}); ${timeline.excludedLater.length} later entr${timeline.excludedLater.length === 1 ? "y was" : "ies were"} ignored. Verify the feed; this is not an all-clear.`,
    ];
    log.info({ event: "handover.response", items: 0, warnings: res.warnings.length, durationMs: Date.now() - started }, "nothing in window");
    return res;
  }
  if (timeline.tonight.length === 0) {
    warnings.push(
      `No entries were logged for the night ending ${dateLabel(req.morningDate)} 07:00 (UTC${formatOffset(timeline.offsetMinutes)}) — verify the feed; this is not an all-clear.`,
    );
  }

  const suspicious = new Set(timeline.sources.filter((s) => looksLikeInstruction(s.text)).map((s) => s.id));
  if (suspicious.size) {
    log.warn({ event: "handover.injection", refs: [...suspicious] }, "instruction-like content in sources");
    for (const id of suspicious) warnings.push(injectionWarning(timeline.sources.find((x) => x.id === id)!));
  }

  const key = cacheKey(deps, req, timeline);
  let generation = !opts.bypassCache ? deps.cache?.get(key) : undefined;
  const pending = !generation && !opts.bypassCache ? deps.inflight?.get(key) : undefined;
  log.info(
    { event: "handover.cache", hit: !!generation, joinedInflight: !!pending, bypass: opts.bypassCache, enabled: !!deps.cache, key: key.slice(0, 16) },
    "cache lookup",
  );
  let cached = !!generation;
  if (!generation && pending) {
    generation = await pending;
    cached = true;
  }

  if (!generation) {
    if (!deps.budget.tryConsume(opts.clientIp)) {
      log.warn({ event: "spend_cap_reached", limit: deps.budget.limit }, "daily generation budget reached");
      throw new BudgetExceededError();
    }
    const run = deps.generator
      .generate({ system: SYSTEM_PROMPT, user: buildUserPrompt(timeline, res.hotel) }, log)
      .then((result): CachedGeneration => {
        const g = { output: result.output, model: result.model, generatedAt: new Date().toISOString(), requestId: opts.requestId };
        // A hash of the raw output ties logs to the cached copy without logging guest text.
        log.info({ event: "llm.output", outputSha256: createHash("sha256").update(JSON.stringify(result.output)).digest("hex").slice(0, 16), threads: result.output.threads.length }, "model output stored");
        // A forced fresh run is not written back: it must not replace what other clients get.
        if (!opts.bypassCache) deps.cache?.set(key, g);
        return g;
      });
    deps.inflight?.set(key, run);
    try {
      generation = await run;
    } finally {
      deps.inflight?.delete(key);
    }
  }

  const guard = runGuard(timeline, generation.output, suspicious, log);
  res.items = guard.items;
  res.notIncluded = guard.notIncluded;
  res.warnings = [...warnings, ...guard.warnings];

  const referenced = new Set([...guard.items.flatMap((i) => i.refs), ...guard.notIncluded.map((n) => n.ref)]);
  for (const s of timeline.sources) {
    if (referenced.has(s.id)) res.sources[s.id] = sourceView(s, guard.translations.get(s.id));
  }

  const byPriority = { act: 0, pending: 0, fyi: 0 };
  const byState: Record<string, number> = {};
  for (const i of guard.items) {
    byPriority[i.priority]++;
    byState[i.state] = (byState[i.state] ?? 0) + 1;
  }
  res.meta = {
    ...res.meta,
    model: generation.model,
    cached,
    generatedAt: generation.generatedAt,
    generatedBy: generation.requestId,
    counts: {
      sourcesInWindow: timeline.sources.length,
      tonight: timeline.tonight.length,
      excludedLater: timeline.excludedLater.length,
      items: guard.items.length,
      ...byPriority,
      notIncluded: guard.notIncluded.length,
    },
  };
  log.info(
    { event: "handover.response", items: byPriority, states: byState, warnings: res.warnings.length, guard: guard.counts, cached, durationMs: Date.now() - started },
    "handover ready",
  );
  return res;
}
