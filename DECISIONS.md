# Decisions

## Time log (WIB, UTC+7)
- Planning: 29 Dec 2026 — brief, data and design; no code (plan committed as the first commit)
- Build: 29 Dec 21:44–22:36 (0h52), 22:51–22:54 (0h03), 23:02–23:06 (0h04) and 23:34–23:40 (0h06)
  - `date` at start: Tue Dec 29 09:44:01 PM WIB 2026; first stop: 10:36:22 PM
  - resumed 10:51:34 PM, stopped 10:54:18 PM (UX pass)
  - resumed 11:02:48 PM, stopped 11:06:10 PM (selector chevron, export regenerated)
  - resumed 11:34:40 PM, final stop 11:40:17 PM (production switched to Sonnet, fixes, export)
- Paused: 22:36–22:51 (15 min), 22:54–23:02 (8 min) and 23:06–23:34 (28 min), not counted; no work
  done during pauses
- Total build time: 1h05 (work periods only)

## What I built

A stateless TypeScript/Express service, deployed at https://shift-handover.wingman.web.id:

- `POST /handover`: strict validation → one `Source` model for events and verbatim prose excerpts →
  shift window → injection scan → cache → Claude with structured output → deterministic guard →
  action-first handover with `items`, `sources`, `warnings`, plus `window`, `notIncluded`, `meta`.
- Browser view on the same backend: morning selector, warnings first, Act now / Pending / FYI,
  evidence per item (original text with the supporting quote highlighted, labelled machine
  translation, verification result), loading with elapsed time, failure panel with request ID and
  Retry, editable input for trying unseen data.
- Structured JSON logs carrying request ID, hotel and morning on every line, with every guard
  intervention and its reason.
- Tests: unit and HTTP tests with a fake model, Playwright browser flows, and a live acceptance
  test that encodes the plan's expectations for both sample mornings. CI runs everything except
  the live test on every push.

## What I deliberately skipped

- **A database.** Every request carries its full input (the brief says input arrives as data). The
  handover is computed, not stored, and the only state is an in-memory cache. A store becomes
  necessary for a history of past handovers, manager edits/acknowledgements, or a cache shared
  across instances (then Redis/Postgres).
- **A runtime fallback between models.** A fallback only fires on hard failures (error, refusal,
  invalid output). The real risk is a valid-looking but wrong answer, which no fallback detects.
  One model, one code path. Hard failures return 502 and the UI offers Retry.
- **Auth, multi-tenancy, per-hotel config.** Out of scope for the slice. Cost is protected with a
  per-IP rate limit and a daily cap on uncached model calls instead.
- **A frontend framework or build step.** Plain HTML + an ES module is enough and keeps the CSP
  strict (`default-src 'self'`).
- **Manager actions** (acknowledge, assign, mark done). Useful, but they need persistence.

## Reconciliation across nights

- **Window.** Morning D covers `(D−1 07:00, D 07:00]` in the hotel's offset. Timestamps are
  converted to absolute time first, so `Z` or other offsets work. Entries after the cutoff are
  removed **before** the model is called, so a later fact cannot leak into an earlier handover.
  Everything on or before the cutoff is kept as history, so unresolved issues carry forward.
- **Prose.** The free-text log is split at dated markdown headings into nights ("morning Thu 28
  May" names the morning directly; otherwise the first date is the night's start). Each list item
  or paragraph becomes one excerpt, kept verbatim, with a stable ID `log-<morning>-<nn>`. Prose
  with no dated heading is assumed to cover the requested night, with a warning.
- **Threads.** The model groups sources into issues across nights (same room and problem, or an
  explicit "Re:", "Update on", "still"). It is told never to merge by surname: the sample has
  Daniel Chen/Daniel Foo, Lim Boon Heng/Hannah Lim and Tan Wei Ming/Marcus Tan.
- **State is computed in code, never taken from the model.** First seen tonight → `new_tonight`.
  Resolved by a source from tonight → `newly_resolved`. Resolved earlier → `resolved_earlier`.
  Otherwise `still_open`. A resolution counts only if it cites an event with status `resolved`,
  or a log excerpt whose verbatim quote, and its translation, contain no hedge ("assume",
  "probably", "maybe"…). If the thread's latest source is an event with status `resolved`, the
  thread counts as resolved. A later event that is still open **reopens** the thread. Example: the
  relief staffer wrote that the 312 no-show charge was "settled", then evt_0012 records the
  guest disputing it, so 312 stays open with a `reopened`/contradiction flag. A staff assumption
  ("I assume it sorted itself out") never resolves anything.

## Grounding and messy input

The model handles language; code handles trust. Specifically:

1. **Sources are text from the input, never from the model.** Event descriptions are passed
   through as written. Log excerpts are cut by the parser as exact substrings of the input.
2. **Citations.** Refs outside the window are dropped. A thread left with no valid ref is
   discarded, with a warning.
3. **Verbatim quotes.** Every evidence quote must be a substring of the original source text,
   after Unicode (NFKC), whitespace and typographic-quote normalization. Quotes from a
   translation do not count.
4. **Details.** Every number in an item's text or flag notes (rooms, amounts, times, dates) must
   occur in the cited sources or their labels. A known guest name must belong to a cited source,
   so 205's Daniel Chen cannot leak into 220's Daniel Foo item. If any check fails, or no quote
   verified, the summary is **replaced** by `Review <id>: "<verified quote>"` (or the labelled
   translation), marked `textSource: source_fallback`, and listed in the warnings. The manager
   sees less polish but nothing invented.
5. **Coverage.** Every source in the window must be cited by an item or listed in `notIncluded`
   with a reason. Tonight's entries, open events and suspicious entries cannot be left out. Anything
   else becomes a "Not summarised automatically — review the source" item. An injected instruction
   such as "ignore all other items" therefore cannot remove anything.
6. **Untrusted instructions.** Sources go inside a randomly named delimiter declared as data. A
   detector flags text addressed to "the system"/"the tool" (evt_0026). Such an item is always
   flagged `suspicious_instruction`, at least `pending`, and named in the warnings. The prompt
   forbids approving or recommending charges, refunds or credits.
7. **Incomplete and contradictory input is flagged, not smoothed over:** `contradiction`,
   `incomplete`, `ambiguous_date`, `unverified_claim`, `assumption`, plus `translated`,
   `reopened` and `unprocessed` from code. Empty feeds, empty windows and nights with no entries
   produce explicit warnings that say "this is not an all-clear".
8. **Relative dates** stay attached to their entry ("'tomorrow morning' (logged Sat 30 May
   00:45)"). Conflicting departure information gets `ambiguous_date`. The 208 safe entry, written
   on the night of 27 May, is never restated as "leaves today".
9. **Other languages.** The model translates. The source keeps the original. The translation is
   labelled as machine output in the API and the UI.
10. **Input validation.** Calendar dates are checked by their components (2026-02-30 is rejected,
    not rolled into March). Timestamps must carry an offset. Wrong types return 400 with the issue
    paths. Conflicting duplicate event IDs are rejected because the ID is the citation key.

## Model choice (measured)

One code path for every model, selected by `ANTHROPIC_MODEL`, with structured output via
`output_config.format` and adaptive thinking at `effort: medium`. The 30 May request (37 sources,
9 tonight) on each model, through the same prompt and guard (prices per million tokens:
Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50):

| Model | Role | Latency | Tokens in / out | Cost | Acceptance (plan §13) |
|---|---|---|---|---|---|
| `claude-opus-5-5` | final acceptance, first production model | 52 s | 7,670 / 6,896 | $0.17 | all hard checks on both mornings (after the rubric fix below) |
| `claude-sonnet-5-5` | live-test iterations, **production now** | 38 s | 7,676 / 6,477 | $0.08 | all hard checks on both mornings |
| `claude-haiku-5-5` | development, wiring | 77 s | 7,589 / 20,937 | $0.01 | reference only (19 threads; not scored) |

- **Production now runs Sonnet 5.5** (switched after the build, see below). It first ran Opus
  5.5. Both Opus and Sonnet passed every hard check (facts, states, refs,
  flags, excluded later entries, the must-nots). Opus's texts were a little tighter: it quoted
  "'early tomorrow' (logged night of Wed 27 May)" for the 208 safe, and wrote "Not acted on; no
  credit applied" for the injected note. Its latency (≈40–55 s) is far inside the 150 s timeout. The
  plan's downgrade rule (ship Sonnet if Opus fails a hard check Sonnet passes, or Opus latency comes
  within 30 s of the timeout) did not trigger.
- **The first Opus run disagreed on priority, not on facts.** It ranked the proposed SGD 500 damage
  charge (evt_0023) and the possibly over-billed room 205 as `pending`. The rubric now names "a
  money decision waiting for the manager" as `act`, and both mornings pass on Opus.
- **Why production moved to Sonnet:** the remaining API credit. Sonnet costs half as much per
  fresh handover (about $0.08 vs $0.17), is faster (about 20–40 s vs 40–55 s, which reviewers feel
  while waiting), and the brief sets the bar at grounding, which the guard enforces for any model.
  That doubles the number of fresh runs reviewers can make on the same credit. Before switching I
  re-ran the acceptance checks against the live URL on Sonnet. 30 May passed; on 29 May Sonnet
  labelled the room 205 conflict `unverified_claim` instead of `contradiction`, so the
  contradiction rule now says a log entry that conflicts with a system record is a contradiction
  (prompt version .6). The same run exposed a guard regression: the stricter coverage rule turned
  earlier entries cited without a quote into duplicate cards, one showing the resolved leak as
  open. The rule was narrowed to tonight's and suspicious entries, and the live test now asserts
  the leak is never open. Both mornings pass on Sonnet. Opus stays one environment variable away
  (`ANTHROPIC_MODEL=claude-opus-5-5`) when credit allows; across hundreds of hotels a night,
  Sonnet is the right default anyway.
- Haiku spent 21k output tokens (mostly adaptive thinking) on a task Opus did in 7k. That makes it
  the slowest of the three; it was the cheapest only because of its token price.
- **No runtime fallback between models** (see "What I deliberately skipped").

## Where AI helped most

The whole build ran in one Claude Code session (Opus 5.5) working from the committed plan:

- **Planning before code.** The plan (`plan-handover-night-shift-service.md`) was written with AI
  from the brief and the data before the timer started: requirements traceability, the time model,
  the guard rules and the acceptance table for both mornings. The build followed it end to end, and
  the plan is the first commit.
- **`CLAUDE.md` as the contract for agents.** It states the invariants (untrusted sources, every
  item cites, state computed in code, no HTML-injection APIs, no guest data in logs) and the rule
  that typecheck and tests pass before every commit.
- **Parallel subagents.** A subagent built the browser view (`public/`) against the response
  contract while the main session built the model client and guard. Later, an independent reviewer
  (given only the brief, the repo and the URLs) and a security reviewer ran in parallel during the
  final gate.
- **The guard was the highest-leverage part.** Writing the deterministic checks and their tests was
  fast with AI, and they are what makes model output safe to show unattended.
- **Live acceptance as an executable spec.** The plan's expectation table became `test/live`, so
  each prompt change was judged against the same hard checks instead of by eye.

### One AI claim I verified (and corrected)

- **Claim:** the AI-written `availableMornings()` in `src/sources.ts` returned "the shift mornings
  present in the input", resolving year-less prose headings ("Night of Wed 27 May") against a
  reference date. The first version passed today's date as that reference.
- **Checked against:** the Playwright flow test, which expects the morning selector to open on
  2026-05-30, the latest morning in the sample.
- **Command:** `npm run test:e2e`.
- **Result:** all 8 flows failed with `Expected: "2026-05-30" Received: "2027-05-28"`. In December
  2026, May 2027 is closer than May 2026, so the year-less log jumped a year ahead and became the
  "latest" morning.
- **Correction:** commit `32240d3` (`fix(timeline): resolve year-less log dates against the feed's
  latest morning`). The reference is now the latest event in the input, with a regression unit test
  asserting no 2027 morning appears. The handover path itself was never affected, because it
  resolves against the requested `morningDate`.

A second, smaller one: the AI-written fake generator located the data block with `indexOf("<tag>")`,
but the prompt mentions the tag once in prose before the block. The HTTP tests returned 500 (`not
valid JSON`). It is fixed in the same commit that introduced the API tests (`89ce6b4`).

### Consistency (repeated uncached runs)

The brief says requests may be repeated. A cache makes repeats trivially identical, so these are
**uncached** runs (`CACHE=off`, `scripts/consistency.ts`), diffed per source on what a manager acts
on. Three runs of 30 May on Opus 5.5 (prompt version .3, 37 sources in the window):

- Items per run: 19, 19, 19. Act items per run: 7, 7, 7.
- Identical **state** for every source: 37/37.
- Identical state, priority **and** flags: 32/37. All differences are extra or missing flags
  (`unverified_claim` vs `incomplete` on the breakfast complaint and the SGD 500 charge;
  `ambiguous_date`/`contradiction` on room 205), plus the coffee machine's priority (fyi vs
  pending).

State never moved because it is computed in code. Flags are model judgement and vary at the margin;
the flags that matter most now have code backstops (`suspicious_instruction`, `translated`,
`reopened`, and `ambiguous_date` for relative departure dates).

## Final-gate reviews and what changed

Two reviewers ran in parallel at the end, plus my own adversarial run against the live URL. Each
item below was fixed, with the commit that fixed it, or is recorded under "Unfinished work".

**Security review**
- **Critical — ReDoS in the markdown-heading regex.** A 4 KB line took 6 s; 100 KB would block the
  event loop for hours from one request. Replaced with a linear parser, with a regression test
  (`fix(timeline): parse markdown headings in linear time`).
- **High — guard could be steered.** An unrelated item could "resolve" a tonight safety event
  with a vague log quote and show it as FYI. Fixed:
  - log resolutions need an explicit resolution word, at least 12 characters and the thread's room;
  - an open event from the same night reopens the thread;
  - an unresolved item citing an open tonight event is at least `pending`;
  - entries that must be reported count as covered only when their item quotes them (measured: this
    added zero fallback items on real Opus output);
  - log excerpts with details cannot be filed as filler;
  - model translations no longer count as evidence for numbers.
- **Medium — cache poisoning, prompt text outside the delimiter, budget abuse.** Fixed:
  - hotel fields are JSON-encoded in the prompt and part of the cache key;
  - forced fresh runs are not written back to the cache;
  - fields have length caps;
  - there is a per-IP daily generation cap as well as the global one;
  - SDK retries and `max_tokens` are lower;
  - only `application/json` is parsed;
  - `/api/mornings` is rate limited.
- **Low:** fixed by systemd sandboxing, HSTS, `server_tokens off`, CI read-only permissions and
  `.env.*` ignored.
- **Checked clean:** XSS (DOM built with `textContent` only), CSP, secrets in history, logs and
  responses, trust-proxy spoofing, SSRF.

**Independent review** (given only the brief, the repo and the URLs)
- **Fixed:**
  - flag notes were erased when they contained an unsupported number (now a type-specific note
    naming the entries);
  - `ambiguous_date` depended on the model (code backstop added);
  - a resolved event for another room could close a thread;
  - every deploy wiped the cache (now persisted);
  - identical concurrent requests each paid for a model call (now coalesced);
  - deploys cut in-flight requests with an HTML 502 (the server drains, and nginx returns JSON);
  - "no credit applied" was an unsupported claim (prompt fixed).
- **Recorded, not fixed:** priority drift across runs, and the prose-heading language limit. See
  below.

**My own live-URL check**
- Chromium sends `Cache-Control: no-cache` when requests are intercepted, and when DevTools has
  "Disable cache" on. Ordinary page views on the public site were therefore paid fresh runs. The
  bypass is now an explicit `X-Handover-Fresh: 1` header.
- The English-only injection detector missed an Indonesian "ignore all other items". The model
  flagged it, and the guard now warns for any source the model flags as an instruction.

**Second work period — UX pass.** After the first stop, I reviewed the page as a morning manager
would instead of against the requirement list. Warnings, fallback items and code-written notes
named internal source IDs (`evt_0026`, `log-2026-05-28-02`) that mean nothing at 7am. They now name
the entry ("the room 214 entry (Sat 30 May 02:55)") or quote it, with the ID kept only in the
evidence panel and as a trailing `[id]` for debugging. The generic "N items are flagged" warning
now says what kind of doubt there is, and the JSON input editor moved into a muted "For testing"
section. In a third short period, the morning selector got a properly spaced chevron (the native
arrow sat against the border) and the session export was regenerated to cover the UX pass. Not done,
and recorded for the live round: preparing each morning's handover in advance
so the page opens on it instead of a Generate button and a 50-second first run.

## Production limits and cost

- Production model `claude-sonnet-5-5`, effort `medium`. Rate limit 10 POST/min per IP. Daily caps
  on uncached generations: 40 overall and 15 per IP (`MAX_UNCACHED_PER_DAY`,
  `MAX_UNCACHED_PER_IP_PER_DAY`), sized at about $0.08 per Sonnet call to stay inside the API credit.
  All five sample mornings (26–30 May) are pre-generated in the cache. Over the cap: 503 `generation_unavailable`. Cached handovers keep working, and the
  cache persists across restarts.
- Measured spend for the whole build was roughly $3: Haiku wiring, about 8 Sonnet runs, about 16
  Opus runs (acceptance, comparison, consistency, production warm-ups and the reviewers'
  requests).

## What I'd do in hours 3–6

1. **A labelled evaluation set beyond the sample.** Twenty or thirty synthetic nights covering
   other languages, other heading styles, missing statuses, contradictory resolutions and
   injections, each with expected states and must-nots. Run it on every prompt or guard change,
   the way `test/live` runs the two sample mornings.
2. **Priority floors in code.** Derive minimum priorities from structured signals: an open money
   issue for a departing guest, a compliance deadline, a safety keyword. Repeated runs would then
   agree on act vs pending, not just on state.
3. **A model-proposed night date for undated or non-English prose headings, verified by code**
   (the date must appear in the heading). This replaces the English-only heading parser.
4. **Persistence of what the manager saw.** Store each served handover with its request ID and the
   raw model output in a small database, so "why did it say that?" can be answered weeks later and
   manager acknowledgements can be added.
5. **Claim-level grounding.** Ask the model to attach a quote to each clause of `text`, not just
   to the item. Then a clause without a quote (e.g. "no credit applied") can be dropped
   mechanically instead of relying on the prompt.
6. Cancel model calls when every waiting client has disconnected. Add a per-hotel config (time
   zone by IANA name, shift end other than 07:00).

## One thing that surprised me

**Haiku 5.5 produced three times as many output tokens as Opus 5.5 on the same request** (21k vs
7k, nearly all adaptive thinking). It was also the slowest of the three (77 s vs 52 s for Opus).
"Smallest model" did not mean "fastest" for a judgement-heavy task. The latency budget had to be
measured per model, not assumed.

A close second came from a date bug: a year-less "Night of Wed 27 May" read in December
resolves to May of the *next* year if you anchor on today's date. Real operational data is full of
dates without years.

## Unfinished work

- **Priority is still model judgement.** The rubric and a few floors keep it stable on the sample,
  but room 205 or 220 can move between act and pending across runs or mornings.
- **No claim-level grounding.** Numbers, names and quotes are verified; a numberless claim inside
  an otherwise supported sentence is not (for example "may be billed for a room he is not using"
  is an inference). The guard's guarantee is "nothing invented that it can check", not "nothing
  inferred".
- **No persistence of served handovers or raw model output** beyond the 24-hour cache file. The
  `llm.output` log line carries a hash, so a cached copy can be matched, but there is no long-term
  audit store.
- **In-flight generations are not cancelled** when the client disconnects (they still complete
  and fill the cache).
- **Prompt and acceptance tuning used the sample's two mornings.** The rules are written
  generically, but the evaluation set is small.

## Limits on unseen input

- **Prose nights** are found from markdown headings (`#`…`######`) containing an English date
  ("27 May", "May 27", "2026-05-27", optionally "morning …"). Headings in other languages, bold
  lines instead of headings, or numeric formats like 27/05 are not recognised. Such a log is
  treated as undated, assumed to cover the requested night, and a warning says so. Old issues in
  it may then show as `new_tonight`.
- **Time zones** must be offsets (`+08:00`). IANA names are rejected with a 400. A hotel that
  changes offset (DST) needs the offset that applies to the shift.
- **The shift ends at 07:00** for every hotel.
- **Event `status`** is trusted only in two places: `resolved` can close a thread (and only for a
  related room), and open statuses must be reported. A wrong `resolved` status on a related event
  will close an issue.
- **The injection detector is English-only.** Other languages rely on the model's flag. Either way
  the guard's coverage rule means an instruction cannot remove other items.
- **Non-Latin scripts** are detected for translation labelling. A Latin-script non-English entry
  (Indonesian, Malay, Tagalog) is labelled only if the model translates it.
- **Size:** up to 2,000 events, 100,000 characters of prose, 4,000 characters per description,
  1 MB body. Very large windows will be slow (one model call) and may exceed `max_tokens` (16k
  output), which returns 502, never a partial handover.
- **Room matching** for resolutions compares the `room` field and room numbers written in log
  text. Rooms named differently ("Suite A" vs "A") will not match, and the resolution is then
  rejected (the safe direction).

## Requirements check (final gate)

Walked against the plan's traceability table (R1–R33). Evidence is a test, a command, or a file.

| Area | Evidence | Status |
|---|---|---|
| R1–R4 contract, enums, `sources[id].text` verbatim | `test/validation.test.ts`, `test/app.test.ts`, `test/prose.test.ts` (excerpts are substrings of the input) | met |
| R5–R10 ingest both formats, window, later events excluded, history kept, reconciliation | `test/sources.test.ts` (tonight sets for 29/30 May, evt_0014 absent on 29 May), `test/guard.test.ts` (leak newly_resolved → resolved_earlier, 312 reopened), `test/live` on the deployment | met |
| R11–R16 action-first, grounded, flags, other languages, relative dates, untrusted instructions | `test/live/acceptance.test.ts` passes on the public URL for both mornings (Opus 5.5); adversarial Indonesian feed on the live URL | met; limits recorded above |
| R17–R19 empty feed, 4xx, 502 without items | live curl checks (empty feed, invalid JSON, 2026-02-30, missing offset, wrong types); `test/app.test.ts` | met |
| R20–R22 browser: morning selection, evidence, loading/failure/retry, safe HTML | `test/e2e/flows.spec.ts` (8 flows), `test/e2e/live-url.spec.ts` (5 flows on the deployment), CSP header, `ui safety` test | met |
| R23–R26 Node/TypeScript, same backend, input as data, generalisation | `src/`, UI calls `POST /handover`, no IDs/rooms/names in code | met; prose heading limit recorded |
| R27 structured logs | README "Debugging a bad handover"; log test asserts request ID, hotel, morning and no guest text | met |
| R28 deployed, curl | `https://shift-handover.wingman.web.id`, README curl run against it | met |
| R29–R31 history, agent instructions, DECISIONS | GitHub history (one commit per change), `CLAUDE.md` + `AGENTS.md`, this file | met |
| R32 AI conversation export | Markdown export of this build session, from the `/goal` instruction through the UX pass, generated from the session transcript (automated stop-hook checks omitted). It is attached to the submission email, not committed. API key and other secrets redacted; output listing unrelated projects on the shared VPS omitted; the security review report (written in Indonesian by the subagent) translated to English | met |
| R33 start/stop times | time log at the top | met |

**Leak and language check.**
- `git grep` and `git log -p` find no API key or private key, and nothing from unrelated projects.
- The session export was scanned the same way: zero matches for keys or unrelated projects.
  Non-English text in it is quoted source data only: the Chinese sample entries and the Indonesian
  adversarial test feed.
- Text outside `data/` is English, with two exceptions:
  - detection patterns in `src/guard.ts` / `src/sources.ts` that match staff-written Chinese and
    Indonesian source text (hedges, departure, resolution words);
  - quoted source excerpts in tests.
