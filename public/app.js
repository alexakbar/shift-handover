// Browser view for the night-shift handover. Plain ES module, no framework, no build.
// All DOM is built with createElement / textContent / setAttribute: source text is untrusted.

const $ = (id) => document.getElementById(id);
const sel = $("morning");
const genBtn = $("generate");
const ta = $("input-json");
const resultEl = $("result");
const errorEl = $("error");
const loadingEl = $("loading");
const footer = $("footer");

const CLIENT_TIMEOUT_MS = 180_000;
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MO = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PRIORITY = { act: "Act now", pending: "Pending", fyi: "FYI" };
const FLAG_LABELS = {
  contradiction: "Contradictory entries",
  incomplete: "Incomplete entry",
  ambiguous_date: "Date unclear",
  unverified_claim: "Unverified claim",
  assumption: "Staff assumption",
  suspicious_instruction: "Suspicious instruction — not followed",
  translated: "Translated",
  reopened: "Reopened",
  unprocessed: "Not summarised automatically",
};
const WARN_FLAGS = new Set(["contradiction", "suspicious_instruction", "unverified_claim", "incomplete", "unprocessed"]);

let sample = null; // last body from /api/sample
let inputTz = null; // hotel.timezone from the textarea
let shown = null; // last rendered HandoverResponse
let lastBody = null; // exact request text for Retry
let uid = 0;
let morningsSeq = 0;
let debounceTimer = 0;
let tickTimer = 0;

// ---------- DOM helper ----------

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of [].concat(children)) {
    if (c === null || c === undefined || c === false || c === "") continue;
    node.append(typeof c === "string" || typeof c === "number" ? String(c) : c);
  }
  return node;
}

const str = (v) => (typeof v === "string" ? v : v === null || v === undefined ? "" : String(v));
const arr = (v) => (Array.isArray(v) ? v : []);

// ---------- Dates ----------

function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str(s));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? d : null;
}

const dayMonth = (d) => `${d.getUTCDate()} ${MO[d.getUTCMonth()]}`;
const fmtDay = (d, year) => `${WD[d.getUTCDay()]} ${dayMonth(d)}${year ? " " + d.getUTCFullYear() : ""}`;
const pad = (n) => String(n).padStart(2, "0");

function offsetMinutes(tz) {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(str(tz));
  if (!m) return null;
  const v = +m[2] * 60 + +m[3];
  return m[1] === "-" ? -v : v;
}

const tzLabel = (tz) => (offsetMinutes(tz) === null ? "hotel time zone unknown" : `UTC${tz}`);

/** A Date whose UTC getters read as hotel-local wall time. */
function toLocal(iso, tz) {
  const ms = Date.parse(str(iso));
  const off = offsetMinutes(tz);
  return Number.isNaN(ms) || off === null ? null : new Date(ms + off * 60_000);
}

function windowText(morning, tz) {
  const d = parseYmd(morning);
  return d ? `Shift ending ${fmtDay(d)}, 07:00 (${tzLabel(tz)})` : "Choose a handover morning";
}

function windowTextFromResponse(res) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(str(res.window?.to));
  const d = m && parseYmd(m[1]);
  if (!d) return windowText(res.morningDate, res.hotel?.timezone);
  return `Shift ending ${fmtDay(d)}, ${m[2]} (UTC${m[3] === "Z" ? "+00:00" : m[3]})`;
}

function fmtStamp(iso, tz) {
  const d = toLocal(iso, tz);
  if (!d) return str(iso) || "unknown";
  return `${fmtDay(d, true)}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} (UTC${tz})`;
}

/** Date of the earliest cited source, for "Still open since …". */
function earliestDate(refs, sources, tz) {
  let best = null;
  for (const ref of refs) {
    const s = sources[ref];
    if (!s) continue;
    let key;
    let d = s.timestamp ? toLocal(s.timestamp, tz) : null;
    if (d) key = d.getTime();
    else {
      d = parseYmd(s.shiftMorning);
      if (!d) continue;
      key = d.getTime() - 3_600_000; // a log night ends on its shift morning
    }
    if (!best || key < best.key) best = { key, label: dayMonth(d) };
  }
  return best && best.label;
}

function stateLabel(item, ctx) {
  switch (item.state) {
    case "new_tonight": return "New tonight";
    case "newly_resolved": return "Resolved overnight";
    case "resolved_earlier": return "Resolved earlier";
    case "still_open": {
      const since = earliestDate(arr(item.refs), ctx.sources, ctx.tz);
      return since ? `Still open since ${since}` : "Still open";
    }
    default: return str(item.state) || "State unknown";
  }
}

// ---------- Quote highlighting ----------

function findRanges(text, quotes) {
  let norm = "";
  const map = [];
  let ws = false;
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) {
      if (!ws) { norm += " "; map.push(i); }
      ws = true;
    } else {
      norm += text[i];
      map.push(i);
      ws = false;
    }
  }
  const ranges = [];
  const missing = [];
  for (const q of quotes) {
    const nq = str(q).replace(/\s+/g, " ").trim();
    if (!nq) continue;
    let from = 0;
    let idx;
    let found = false;
    while ((idx = norm.indexOf(nq, from)) !== -1) {
      found = true;
      ranges.push([map[idx], map[idx + nq.length - 1] + 1]);
      from = idx + nq.length;
    }
    if (!found) missing.push(q);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return { merged, missing };
}

function highlighted(text, quotes, lang) {
  const p = el("p", { class: "source-text", lang });
  if (!text) {
    p.append(el("em", {}, "(empty entry)"));
    return { node: p, missing: quotes };
  }
  const { merged, missing } = findRanges(text, quotes);
  let pos = 0;
  for (const [a, b] of merged) {
    if (a > pos) p.append(text.slice(pos, a));
    p.append(el("mark", {}, text.slice(a, b)));
    pos = b;
  }
  if (pos < text.length) p.append(text.slice(pos));
  return { node: p, missing };
}

// ---------- Item card and evidence ----------

function checkText(c) {
  if (!c) return { ok: false, text: "Verification result not available" };
  if (c.textSource === "source_fallback") return { ok: false, text: "Summary replaced by source text — could not be verified" };
  if (c.textSource === "coverage_fallback") return { ok: false, text: "Not summarised automatically — review the source" };
  let text = c.quotesVerified ? "Quotes verified" : "Quotes could not be verified";
  if (c.detailsVerified === false) text += "; some details could not be verified";
  if (c.resolution === "accepted") text += "; resolution confirmed by a cited source";
  if (c.resolution === "rejected") text += "; claimed resolution rejected — no source confirms it";
  return { ok: !!c.quotesVerified && c.detailsVerified !== false && c.resolution !== "rejected", text };
}

const flagLabel = (f) => FLAG_LABELS[f.type] || str(f.type);
const cls = (v) => str(v).replace(/[^a-z_]/g, "");

function metaList(rows) {
  const items = rows.filter(([, v]) => v !== null && v !== undefined && v !== "");
  return el("dl", { class: "meta-list" }, items.map(([k, v]) => el("div", {}, [el("dt", {}, `${k}:`), el("dd", {}, str(v))])));
}

function sourceBlock(ref, item, ctx) {
  const s = ctx.sources[ref];
  const li = el("li", { class: "source" });
  li.append(el("h4", { class: "source-id" }, [el("code", {}, ref), s ? (s.kind === "log" ? " · night log excerpt" : " · event") : ""]));
  if (!s) {
    li.append(el("p", { class: "note" }, "This source is missing from the response."));
    return li;
  }
  li.append(metaList([
    ["When", s.when || s.timestamp],
    ["Night", s.kind === "log" && s.night !== s.when ? s.night : null],
    ["Room", s.room],
    ["Status", s.status],
    ["Type", s.type],
    ["Guest", s.guest],
    ["Language", s.kind === "log" ? s.language : null],
  ]));
  const quotes = arr(item.evidence).filter((e) => e && e.ref === ref).map((e) => str(e.quote));
  if (item.resolvedBy && item.resolvedBy.ref === ref) quotes.push(str(item.resolvedBy.quote));
  const lang = /^[a-z]{2,3}$/.test(str(s.language)) && s.language !== "en" ? s.language : null;
  const { node, missing } = highlighted(str(s.text), quotes, lang);
  li.append(el("p", { class: "label" }, "Original text"), node);
  if (missing.length) {
    li.append(el("p", { class: "note" }, `Quoted but not found verbatim in this text: ${missing.map((q) => `“${q}”`).join(" ")}`));
  }
  if (s.translation) {
    li.append(el("p", { class: "label" }, "Machine translation (not the original)"), el("p", { class: "translation" }, str(s.translation)));
  }
  return li;
}

function evidencePanel(item, ctx, id) {
  const refs = arr(item.refs);
  const flags = arr(item.flags);
  const check = checkText(item.checks);
  const panel = el("div", { id, class: "evidence", "data-testid": "evidence-panel", tabindex: "-1", hidden: true });
  panel.append(el("p", { class: `check ${check.ok ? "check-ok" : "check-warn"}` }, check.text));
  if (flags.length) {
    panel.append(el("h3", {}, "Flags"), el("ul", { class: "flag-notes" }, flags.map((f) => el("li", {}, [
      el("strong", {}, `${flagLabel(f)}: `),
      str(f.note) || "No note given.",
      arr(f.refs).length ? ` (${arr(f.refs).join(", ")})` : "",
    ]))));
  }
  if (item.resolvedBy) {
    panel.append(el("p", { class: "resolved-by" }, [el("strong", {}, "Resolved by "), el("code", {}, str(item.resolvedBy.ref)), `: “${str(item.resolvedBy.quote)}”`]));
  }
  panel.append(el("h3", {}, `Sources (${refs.length})`), el("ol", { class: "sources" }, refs.map((r) => sourceBlock(r, item, ctx))));
  return panel;
}

function card(item, ctx) {
  const n = ++uid;
  const panelId = `evidence-${n}`;
  const textId = `item-text-${n}`;
  const refs = arr(item.refs);
  const flags = arr(item.flags);
  const toggle = el("button", {
    type: "button", class: "evidence-toggle", "data-testid": "evidence-toggle",
    "aria-expanded": "false", "aria-controls": panelId, "aria-describedby": textId,
  }, `Evidence (${refs.length})`);
  const panel = evidencePanel(item, ctx, panelId);
  const setOpen = (open, focus) => {
    toggle.setAttribute("aria-expanded", String(open));
    panel.hidden = !open;
    if (focus) toggle.focus();
  };
  toggle.addEventListener("click", () => setOpen(panel.hidden));
  const onKey = (e) => {
    if (e.key === "Escape" && !panel.hidden) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false, true);
    }
  };
  toggle.addEventListener("keydown", onKey);
  panel.addEventListener("keydown", onKey);

  const chips = flags.map((f) => el("li", { class: `chip${WARN_FLAGS.has(f.type) ? " chip-warn" : ""}`, title: str(f.note) || null }, flagLabel(f)));
  if (item.checks?.textSource === "source_fallback") chips.push(el("li", { class: "chip chip-warn" }, "Summary not verified"));

  return el("li", {
    class: `item prio-${cls(item.priority)}`, "data-testid": "item",
    "data-priority": str(item.priority), "data-state": str(item.state),
  }, [
    el("div", { class: "item-meta" }, [
      el("span", { class: "badge" }, PRIORITY[item.priority] || str(item.priority)),
      el("span", { class: "state" }, stateLabel(item, ctx)),
    ]),
    el("p", { class: "item-text", id: textId }, str(item.text)),
    chips.length ? el("ul", { class: "chips", "aria-label": "Flags" }, chips) : null,
    toggle,
    panel,
  ]);
}

// ---------- Result rendering ----------

function section(key, title, items, ctx) {
  const id = `section-${key}`;
  return el("section", { id, class: `section section-${key}`, "data-testid": id, "aria-labelledby": `${id}-h` }, [
    el("h2", { id: `${id}-h` }, `${title} (${items.length})`),
    items.length ? el("ul", { class: "items" }, items.map((i) => card(i, ctx))) : el("p", { class: "none" }, `No items marked ${title.toLowerCase()}.`),
  ]);
}

function collapsible(key, title, count, body) {
  const id = `section-${key}`;
  return el("details", { id, class: "section collapsed", "data-testid": id }, [
    el("summary", {}, el("span", { class: "h2" }, `${title} (${count})`)),
    count ? body : el("p", { class: "none" }, "None."),
  ]);
}

function notIncludedList(entries, ctx) {
  return el("ul", { class: "not-included" }, entries.map((e) => {
    const s = ctx.sources[e.ref];
    return el("li", { class: "source" }, [
      el("h3", { class: "source-id" }, el("code", {}, str(e.ref))),
      s ? metaList([["When", s.when || s.timestamp], ["Room", s.room], ["Status", s.status]]) : null,
      el("p", {}, [el("strong", {}, "Reason: "), str(e.reason) || "No reason given."]),
      s ? el("p", { class: "label" }, "Original text") : null,
      s ? highlighted(str(s.text), []).node : el("p", { class: "note" }, "Source text not included in the response."),
      s && s.translation ? el("p", { class: "label" }, "Machine translation (not the original)") : null,
      s && s.translation ? el("p", { class: "translation" }, str(s.translation)) : null,
    ]);
  }));
}

function render(res, requestId) {
  shown = res;
  uid = 0;
  const ctx = { sources: res.sources && typeof res.sources === "object" ? res.sources : {}, tz: res.hotel?.timezone };
  const items = arr(res.items);
  const warnings = arr(res.warnings).map(str);
  const notIncluded = arr(res.notIncluded);
  const groups = { act: [], pending: [], fyi: [], earlier: [] };
  for (const it of items) {
    if (it.state === "resolved_earlier") groups.earlier.push(it);
    else (groups[it.priority] || groups.fyi).push(it);
  }
  if (!items.length && !warnings.length) warnings.push("The handover contains no items. Verify the feed before assuming the night was quiet.");

  if (res.hotel) $("hotel-name").textContent = str(res.hotel.name || res.hotel.id);
  const nodes = [el("p", { id: "stale", class: "stale", hidden: true })];
  if (warnings.length) {
    nodes.push(el("section", { class: "warnings", "data-testid": "warnings", "aria-labelledby": "warnings-h", tabindex: "-1" }, [
      el("h2", { id: "warnings-h" }, `Warnings (${warnings.length})`),
      el("ul", {}, warnings.map((w) => el("li", {}, w))),
    ]));
  }
  const links = [
    ["act", `${groups.act.length} act now`],
    ["pending", `${groups.pending.length} pending`],
    ["fyi", `${groups.fyi.length} FYI`],
    ["resolved-earlier", `${groups.earlier.length} resolved earlier`],
    ["not-included", `${notIncluded.length} not included`],
  ];
  const summary = el("nav", { class: "summary", "data-testid": "summary", "aria-label": "Handover summary", tabindex: "-1" }, [
    el("ul", {}, links.map(([k, t]) => el("li", {}, el("a", { href: `#section-${k}`, class: `sum-${k}` }, t)))),
  ]);
  if (!items.length) {
    summary.append(
      el("p", { class: "empty" }, "No handover items were produced. Read these warnings and check the feed before assuming the night was quiet:"),
      el("ul", { class: "empty-warnings" }, warnings.map((w) => el("li", {}, w))),
    );
  }
  summary.addEventListener("click", (e) => {
    const a = e.target.closest("a");
    const target = a && document.getElementById(a.getAttribute("href").slice(1));
    if (target && target.tagName === "DETAILS") target.open = true;
  });
  nodes.push(
    summary,
    section("act", "Act now", groups.act, ctx),
    section("pending", "Pending", groups.pending, ctx),
    section("fyi", "FYI", groups.fyi, ctx),
    collapsible("resolved-earlier", "Resolved earlier", groups.earlier.length, el("ul", { class: "items" }, groups.earlier.map((i) => card(i, ctx)))),
    collapsible("not-included", "Not included", notIncluded.length, notIncludedList(notIncluded, ctx)),
  );
  resultEl.replaceChildren(...nodes);
  resultEl.hidden = false;
  $("intro").hidden = true;

  const meta = res.meta || {};
  footer.replaceChildren(metaList([
    ["Request ID", meta.requestId || requestId || "unknown"],
    ["Model", meta.model || "none (no model call needed)"],
    ["Result", meta.cached ? "Cached (identical request served from cache)" : "Fresh"],
    ["Generated", fmtStamp(meta.generatedAt, ctx.tz)],
    ["Prompt version", meta.promptVersion],
  ]));

  updateWindow();
  announce(`Handover ready: ${links.slice(0, 3).map((l) => l[1]).join(", ")}${warnings.length ? `, ${warnings.length} warnings` : ""}.`);
  (resultEl.querySelector(".warnings") || summary).focus();
}

// ---------- Loading and errors ----------

function announce(text) {
  const a = $("announcer");
  a.textContent = "";
  setTimeout(() => { a.textContent = text; }, 50);
}

function setLoading(on) {
  genBtn.disabled = on;
  genBtn.textContent = on ? "Generating…" : "Generate handover";
  $("main").setAttribute("aria-busy", String(on));
  loadingEl.hidden = !on;
  clearInterval(tickTimer);
  if (on) {
    errorEl.hidden = true;
    resultEl.hidden = true;
    $("intro").hidden = true;
    const start = Date.now();
    const tick = () => {
      $("ticker-text").textContent = `Generating handover… ${Math.floor((Date.now() - start) / 1000)} s — usually under a minute`;
    };
    tick();
    tickTimer = setInterval(tick, 1000);
  }
}

const STATUS_TEXT = {
  400: "The service rejected the input. Fix the problems listed below in the input panel.",
  413: "The input is too large for the service (limit 1 MB).",
  429: "Too many requests from this address. Wait a minute, then retry.",
  502: "The handover could not be generated. This is not an empty handover — nothing was produced.",
  503: "Generation is paused: today's limit for new handovers was reached. Handovers generated earlier are still served.",
  500: "The service hit an unexpected error.",
};

function showError({ title, message, status, code, requestId, serverMessage, issues, retry }) {
  const children = [
    el("h2", { id: "error-title" }, title || "Handover not generated"),
    el("p", { class: "error-message" }, message),
  ];
  if (serverMessage && serverMessage !== message) children.push(el("p", {}, [el("strong", {}, "Service message: "), serverMessage]));
  children.push(metaList([["HTTP status", status], ["Error code", code], ["Request ID", requestId]]));
  const list = arr(issues);
  if (list.length) {
    children.push(el("h3", {}, "Problems in the input"), el("ul", { class: "issues" }, list.map((i) => el("li", {}, [
      el("code", {}, str(i.path) || "(body)"), `: ${str(i.message)}`,
    ]))));
  }
  if (retry) {
    const btn = el("button", { type: "button", class: "primary", "data-testid": "retry" }, "Retry the same request");
    btn.addEventListener("click", () => send(lastBody));
    children.push(btn);
  }
  errorEl.replaceChildren(...children);
  errorEl.hidden = false;
  resultEl.hidden = true;
  $("intro").hidden = true;
  if (status || retry) footer.textContent = `Last request failed${requestId ? ` · Request ID ${requestId}` : ""}.`;
  errorEl.focus();
}

// ---------- Requests ----------

function parseInput() {
  let v;
  try {
    v = JSON.parse(ta.value);
  } catch (e) {
    return { error: `The input is not valid JSON: ${e.message}` };
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "The input must be a JSON object with hotel, events, proseText and morningDate." };
  return { value: v };
}

function generate() {
  const parsed = parseInput();
  if (parsed.error) {
    $("input-panel").open = true;
    showError({ title: "Input not sent", message: `${parsed.error} Fix it in the input panel, then press Generate again.` });
    return;
  }
  const body = { ...parsed.value };
  if (sel.value) body.morningDate = sel.value;
  send(JSON.stringify(body));
}

async function send(bodyText) {
  if (bodyText === null) return;
  lastBody = bodyText;
  setLoading(true);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CLIENT_TIMEOUT_MS);
  let res;
  let data = null;
  try {
    res = await fetch("/handover", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: bodyText,
      signal: ctrl.signal,
    });
    try { data = await res.json(); } catch { data = null; }
  } catch (e) {
    clearTimeout(timer);
    setLoading(false);
    showError({
      title: "Could not reach the service",
      message: e.name === "AbortError"
        ? "No response after 3 minutes. The service may be overloaded."
        : "The request did not reach the server (network error). Check the connection, then retry.",
      retry: true,
    });
    return;
  }
  clearTimeout(timer);
  setLoading(false);
  const requestId = str(data?.requestId) || res.headers.get("X-Request-Id") || "";
  if (res.ok && data && Array.isArray(data.items)) {
    render(data, requestId);
    return;
  }
  showError({
    message: res.ok ? "The service answered, but the response is not a valid handover." : STATUS_TEXT[res.status] || `The request failed (HTTP ${res.status}).`,
    status: res.status,
    code: str(data?.error),
    requestId,
    serverMessage: str(data?.message),
    issues: res.status === 400 ? data?.issues : null,
    retry: true,
  });
}

function setInputStatus(text, isError) {
  const p = $("input-status");
  p.textContent = text;
  p.classList.toggle("is-error", !!isError);
}

function applyInput(body) {
  const name = body?.hotel && (body.hotel.name || body.hotel.id);
  if (!shown) $("hotel-name").textContent = typeof name === "string" && name ? name : "Unnamed hotel";
  inputTz = body?.hotel?.timezone;
}

function fillMornings(list, inputMorning) {
  const prev = sel.value;
  const dates = [...new Set(arr(list).filter((d) => parseYmd(d)))];
  const extra = parseYmd(inputMorning) && !dates.includes(inputMorning) ? inputMorning : null;
  const all = extra ? [...dates, extra].sort().reverse() : dates;
  sel.replaceChildren(...all.map((d) => el("option", { value: d },
    `${fmtDay(parseYmd(d), true)}${d === dates[0] ? " (latest)" : ""}${d === extra ? " (from input)" : ""}`)));
  if (!all.length) sel.append(el("option", { value: "" }, "No shift mornings found"));
  sel.value = all.includes(prev) ? prev : dates[0] || all[0] || "";
  updateWindow();
}

async function refreshMornings(body) {
  const seq = ++morningsSeq;
  setInputStatus("Finding shift mornings in the input…");
  try {
    const res = await fetch("/api/mornings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ hotel: body.hotel, events: body.events, proseText: body.proseText }),
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (seq !== morningsSeq) return;
    if (!res.ok) {
      const issues = arr(data?.issues).slice(0, 3).map((i) => `${str(i.path) || "(body)"}: ${str(i.message)}`);
      setInputStatus(`Could not list shift mornings (HTTP ${res.status}). ${str(data?.message)} ${issues.join("; ")}`.trim(), true);
      fillMornings([], body.morningDate);
      return;
    }
    const list = arr(data?.mornings);
    fillMornings(list, body.morningDate);
    setInputStatus(list.length ? `Found ${list.length} shift morning${list.length === 1 ? "" : "s"} in the input.` : "No shift mornings found in the input.");
  } catch {
    if (seq !== morningsSeq) return;
    setInputStatus("Could not reach the service to list shift mornings.", true);
    fillMornings([], body.morningDate);
  }
}

function updateWindow() {
  const isShown = shown && !resultEl.hidden && shown.morningDate === sel.value;
  $("window-text").textContent = isShown ? windowTextFromResponse(shown) : windowText(sel.value, inputTz);
  const stale = $("stale");
  if (stale && shown) {
    stale.hidden = isShown || !sel.value;
    const d = parseYmd(shown.morningDate);
    stale.textContent = `Showing the handover for ${d ? fmtDay(d) : shown.morningDate}. Press Generate for the selected morning.`;
  }
}

function loadInto(body) {
  ta.value = JSON.stringify(body, null, 2);
  applyInput(body);
  return refreshMornings(body);
}

async function loadSample() {
  setInputStatus("Loading sample…");
  try {
    const res = await fetch("/api/sample", { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    sample = await res.json();
    await loadInto(sample);
  } catch (e) {
    setInputStatus(`Could not load the sample (${e.message}). Paste a request body here instead.`, true);
    $("hotel-name").textContent = "No input loaded";
    $("input-panel").open = true;
    fillMornings([], null);
  }
}

// ---------- Wiring ----------

genBtn.addEventListener("click", generate);
sel.addEventListener("change", updateWindow);
$("reset-sample").addEventListener("click", () => (sample ? loadInto(sample) : loadSample()));
ta.addEventListener("input", () => {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    const parsed = parseInput();
    if (parsed.error) {
      setInputStatus(parsed.error, true);
      return;
    }
    applyInput(parsed.value);
    refreshMornings(parsed.value);
  }, 600);
});

loadSample();
