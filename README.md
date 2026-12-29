# Shift Handover

Generates the morning handover for a hotel front desk from a structured event feed plus free-text
night logs. The handover is **action-first** (act now / pending / FYI) and every statement traces
back to a source entry that the manager can open in the browser.

- **Browser view:** https://shift-handover.wingman.web.id
- **API:** `POST https://shift-handover.wingman.web.id/handover`
- **Design and tradeoffs:** [DECISIONS.md](DECISIONS.md) · original plan:
  [plan-handover-night-shift-service.md](plan-handover-night-shift-service.md) · task:
  [BRIEF.md](BRIEF.md)

![Handover for 30 May, desktop](docs/screenshots/handover-desktop.png)

## Try it with curl

No clone needed: the service serves the sample data as a ready-made request body.

```bash
URL=https://shift-handover.wingman.web.id
curl -s "$URL/api/sample?morningDate=2026-05-30" \
  | curl -s "$URL/handover" -H 'Content-Type: application/json' -d @- | jq
```

From a clone, built from `data/` with `jq`:

```bash
jq -n --slurpfile e data/events.json --rawfile p data/night-logs.md \
  '{hotel: $e[0].hotel, events: $e[0].events, proseText: $p, morningDate: "2026-05-29"}' \
  | curl -s https://shift-handover.wingman.web.id/handover -H 'Content-Type: application/json' -d @- \
  | jq '.items[] | {priority, state, text, refs}'
```

The first request for a given input calls the model (about 20–40 seconds on Sonnet 5.5). Repeats are
served from a cache that survives restarts. Send `X-Handover-Fresh: 1` to force a fresh
generation; it counts against a small daily budget (global and per IP) and is not written back to
the cache. (`Cache-Control: no-cache` is deliberately ignored: browsers send it on their own.)

Empty feed (returns a warning, never "all clear"):

```bash
curl -s https://shift-handover.wingman.web.id/handover -H 'Content-Type: application/json' \
  -d '{"hotel":{"id":"lumen-sg","name":"Lumen Boutique Hotel","timezone":"+08:00"},"events":[],"proseText":"","morningDate":"2026-05-30"}'
```

## Contract

Request: `hotel {id, name?, timezone "+08:00"}`, `events[] {id, timestamp (ISO 8601 with offset),
description, type?, room?, guest?, status?}`, `proseText` (markdown/free text, may be empty),
`morningDate` (`YYYY-MM-DD`). Extra fields are ignored. Body ≤ 1 MB.

Response 200:

| Field | Meaning |
|---|---|
| `items[]` | `text`, `priority` (`act`/`pending`/`fyi`), `state` (`still_open`/`newly_resolved`/`new_tonight`/`resolved_earlier`), `refs`, plus `flags[]`, `evidence[]` (verbatim quotes), `resolvedBy`, `checks` (what the guard verified) |
| `sources{id}` | `text` = original event description or verbatim log excerpt (log IDs `log-<shift morning>-<nn>`), plus `when`, `room`, `status`, `language`, `translation` (machine translation, labelled) |
| `warnings[]` | feed problems, suspicious entries, unverifiable items |
| `window` | the shift covered: `(morningDate−1 07:00, morningDate 07:00]` in hotel time |
| `notIncluded[]` | sources deliberately left out (resolved routine items, filler) with a reason |
| `meta` | `requestId`, `model`, `promptVersion`, `cached`, counts |

Errors carry `{error, message, requestId}` and never `items`: `400 invalid_json`,
`400 invalid_request` (+ `issues[{path, message}]`), `413 payload_too_large`, `429 rate_limited`,
`502 generation_failed`, `503 generation_unavailable` (daily budget), `500 internal_error`.
Every response has an `X-Request-Id` header. `meta.generatedBy` is the request ID of the request
that produced the model output (for cached responses, the original one).

Other endpoints: `GET /api/sample?morningDate=` (sample request body), `POST /api/mornings`
(shift mornings present in an input), `GET /healthz`.

## How it works

```
POST /handover
  → validate (zod; strict calendar dates; timestamps must carry an offset)   4xx
  → empty feed? → 200 + "No input received; verify the feed."               no model call
  → normalize events + split prose into verbatim excerpts (one Source model)
  → window: keep everything up to 07:00 on the morning; later entries never reach the model
  → injection scan (instructions addressed to "the tool"/"the system")
  → cache (hash of prompt version, model, morning, hotel, windowed sources)
  → Claude, structured output: threads, notIncluded, translations
  → guard (deterministic): refs, verbatim quotes, numbers & names, resolution, state, coverage
  → response
```

**The model handles language; code handles trust.** The model groups entries into issue threads,
writes the summary, translates and flags contradictions. Code decides the window, the state of
every item, which citations and quotes stand, whether a resolution counts, and that nothing was
dropped. See [DECISIONS.md](DECISIONS.md#grounding-and-messy-input) for the full list.

| Module | Role |
|---|---|
| `src/contract.ts` | request schema, response types |
| `src/time.ts` | strict parsing, cutoff, shift morning, labels |
| `src/prose.ts` | free text → night sections → verbatim excerpts |
| `src/sources.ts` | normalization and windowing |
| `src/injection.ts` | instruction detector |
| `src/llm/` | prompt, output schema, Anthropic client, fake generator for tests |
| `src/guard.ts` | verification, state, coverage, priority, warnings |
| `src/handover.ts` | orchestration, cache, spend cap, logging |
| `public/` | browser view (plain HTML + ES module, no build) |

## Debugging a bad handover

Logs are JSON lines (pino) on stdout, in journald on the server. Every line of a request carries
`requestId`, `hotelId` and `morningDate`. No guest names or source text are logged, only IDs and
counts. The request ID is in the `X-Request-Id` header, in `meta.requestId`, and in the footer and
error panel of the browser view.

```bash
journalctl -u shift-handover -o cat | grep '"requestId":"<id>"' | jq -c '{event, action, refs, reason, kind}'
```

| Event | Tells you |
|---|---|
| `handover.window` | the shift window, how many sources were in it, which later IDs were excluded, which prose nights were found, whether prose had no dated heading |
| `handover.injection` | entries that looked like instructions |
| `handover.cache` | hit or miss |
| `llm.request` / `llm.response` / `llm.error` | model, effort, latency, tokens, stop reason, failure kind |
| `guard.decision` | every intervention: `ref_dropped`, `quote_rejected`, `text_replaced`, `resolution_rejected`, `reopened`, `coverage_fallback`, `not_included_rejected`, `priority_adjusted`, with refs and reason |
| `handover.response` | items by priority and state, warnings, duration |

Typical questions: *"Why is this item showing source text?"* → `guard.decision` `text_replaced`
with the unsupported number or name. *"Why is X missing?"* → `handover.window` (was it after the
cutoff?) and `coverage_fallback`. *"Why is it still open?"* → `resolution_rejected` / `reopened`.

## Run locally

```bash
nvm use            # Node 22
npm ci
cp .env.example .env   # set ANTHROPIC_API_KEY; ANTHROPIC_MODEL defaults to claude-haiku-5-5
npm run dev        # http://127.0.0.1:8090
HANDOVER_GENERATOR=fake npm run dev   # no API key: deterministic fake model (refused in production)
```

## Tests

```bash
npm run typecheck
npm test            # unit + HTTP, fake generator, no network (seconds)
npm run test:e2e    # Playwright browser flows against the real server with the fake generator
npm run test:live   # LIVE=1, real model, checks the plan's acceptance expectations; costs credit
LIVE=1 LIVE_URL=https://shift-handover.wingman.web.id npx vitest run test/live   # same checks on the deployment
E2E_BASE_URL=https://shift-handover.wingman.web.id npx playwright test live-url  # real browser on the deployment
npx tsx scripts/consistency.ts 2026-05-30 3   # repeated uncached runs, diffed per source
```

CI (GitHub Actions) runs typecheck, unit tests, build and the Playwright flows on every push.

Screenshots below come from the deployed service with the real model (`live-url.spec.ts`):

| Screenshot | |
|---|---|
| 30 May, desktop (above) | [handover-desktop.png](docs/screenshots/handover-desktop.png) |
| 29 May, desktop | [handover-29-may.png](docs/screenshots/handover-29-may.png) |
| Mobile (390 px) | [handover-mobile.png](docs/screenshots/handover-mobile.png) |
| Loading | [loading.png](docs/screenshots/loading.png) |
| Failure with Retry | [failure.png](docs/screenshots/failure.png) |

## Deploy

Own VPS: systemd unit `shift-handover` (`node dist/server.js` on `127.0.0.1:8090`, dedicated
user, sandboxed, `MemoryMax=300M`, env in `/etc/shift-handover.env`, cache persisted in
`/var/lib/shift-handover/`), nginx with Let's Encrypt in front (`deploy/`). Production limits: 10
POST/min per IP, at most 40 uncached generations per day (15 per IP); cached handovers are
unlimited. Production model: `claude-sonnet-5-5` (Opus 5.5 also passes the acceptance checks; see
DECISIONS.md for the comparison). Deploy with `deploy-shift-handover.sh` on the server (source: `scripts/deploy.sh`):
pull, `npm ci`, build, prune, restart, health check, automatic rollback on failure.

## Data

`data/events.json` and `data/night-logs.md` and `BRIEF.md` are copied from
[Vouch-SG-Pte-Ltd/full-stack-engineer-assessment](https://github.com/Vouch-SG-Pte-Ltd/full-stack-engineer-assessment)
and are used as the sample input.
