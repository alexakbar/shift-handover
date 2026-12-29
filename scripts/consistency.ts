// Repeats uncached handovers for one morning and diffs what matters to a manager: for every source,
// the state and priority of the item citing it, its flags, and whether it was left out.
// Usage: npx tsx scripts/consistency.ts 2026-05-30 3   (real model, costs credit)
import { readFileSync, writeFileSync } from "node:fs";
import request from "supertest";
import { createApp } from "../src/app.js";
import type { HandoverResponse } from "../src/contract.js";

const morning = process.argv[2] ?? "2026-05-30";
const runs = Number(process.argv[3] ?? 3);
const events = JSON.parse(readFileSync("data/events.json", "utf8"));
const body = { hotel: events.hotel, events: events.events, proseText: readFileSync("data/night-logs.md", "utf8"), morningDate: morning };
const app = createApp({ cache: false, rateLimitPerMinute: 1000, maxUncachedPerDay: 100 });

type View = Record<string, string>;

function view(h: HandoverResponse): View {
  const v: View = {};
  for (const n of h.notIncluded) v[n.ref] = "not included";
  for (const i of h.items) {
    const flags = i.flags.map((f) => f.type).filter((t) => t !== "translated").sort().join("+");
    for (const r of i.refs) v[r] = `${i.state}/${i.priority}${flags ? ` [${flags}]` : ""}`;
  }
  return v;
}

const results: HandoverResponse[] = [];
for (let n = 1; n <= runs; n++) {
  const t0 = Date.now();
  const res = await request(app).post("/handover").send(body);
  if (res.status !== 200) throw new Error(`run ${n}: HTTP ${res.status} ${JSON.stringify(res.body)}`);
  results.push(res.body as HandoverResponse);
  console.error(`run ${n}: ${res.body.items.length} items in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

const views = results.map(view);
const ids = [...new Set(views.flatMap((v) => Object.keys(v)))].sort();
let stateAgree = 0;
let fullAgree = 0;
const lines: string[] = [];
for (const id of ids) {
  const vals = views.map((v) => v[id] ?? "missing");
  const states = new Set(vals.map((x) => x.split("/")[0]));
  const full = new Set(vals);
  if (states.size === 1) stateAgree++;
  if (full.size === 1) fullAgree++;
  else lines.push(`${id}: ${vals.join(" | ")}`);
}
const summary = [
  `morning ${morning}, ${runs} uncached runs on ${results[0]?.meta.model}`,
  `items per run: ${results.map((r) => r.items.length).join(", ")}; act per run: ${results.map((r) => r.meta.counts.act).join(", ")}`,
  `sources with identical state across runs: ${stateAgree}/${ids.length}`,
  `sources with identical state, priority and flags: ${fullAgree}/${ids.length}`,
  "differences:",
  ...lines,
].join("\n");
console.log(summary);
writeFileSync(`/tmp/consistency-${morning}.txt`, summary);
