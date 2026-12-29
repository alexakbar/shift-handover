import { describe, expect, it } from "vitest";
import { parseRequest } from "../src/contract.js";
import { availableMornings, buildTimeline } from "../src/sources.js";
import { sampleRequest } from "./helpers.js";

function timeline(morningDate: string) {
  const r = parseRequest(sampleRequest(morningDate));
  if (!r.ok) throw new Error("sample invalid");
  return buildTimeline(r.request);
}

describe("windowing", () => {
  it("morning 29 May: tonight is evt_0012/13/15/16/17 and later events are excluded", () => {
    const t = timeline("2026-05-29");
    expect(t.tonight.map((s) => s.id).sort()).toEqual(["evt_0012", "evt_0013", "evt_0015", "evt_0016", "evt_0017"]);
    const ids = t.sources.map((s) => s.id);
    for (const id of ["evt_0014", "evt_0018", "evt_0019", "evt_0020", "evt_0021", "evt_0022", "evt_0023", "evt_0025", "evt_0026"]) {
      expect(ids).not.toContain(id);
      expect(t.excludedLater).toContain(id);
    }
    expect(ids).toContain("evt_0024");
    expect(ids).toContain("log-2026-05-28-10");
    expect(t.window).toMatchObject({ from: "2026-05-28T07:00:00+08:00", to: "2026-05-29T07:00:00+08:00" });
  });

  it("morning 30 May: tonight has 9 events and nothing is excluded", () => {
    const t = timeline("2026-05-30");
    expect(t.tonight.map((s) => s.id).sort()).toEqual([
      "evt_0014", "evt_0018", "evt_0019", "evt_0020", "evt_0021", "evt_0022", "evt_0023", "evt_0025", "evt_0026",
    ]);
    expect(t.excludedLater).toEqual([]);
    expect(t.sources).toHaveLength(26 + 11);
  });

  it("sorts out-of-order events chronologically and places log excerpts at the end of their night", () => {
    const ids = timeline("2026-05-30").sources.map((s) => s.id);
    expect(ids.indexOf("evt_0024")).toBeLessThan(ids.indexOf("evt_0006"));
    expect(ids.indexOf("log-2026-05-28-01")).toBeGreaterThan(ids.indexOf("evt_0011"));
    expect(ids.indexOf("log-2026-05-28-11")).toBeLessThan(ids.indexOf("evt_0012"));
  });

  it("labels sources in hotel time and detects non-Latin script", () => {
    const t = timeline("2026-05-30");
    const e = t.sources.find((s) => s.id === "evt_0014")!;
    expect(e.when).toBe("Sat 30 May 00:45");
    expect(t.sources.find((s) => s.id === "log-2026-05-28-10")!.nonLatinScript).toBe(true);
    expect(t.sources.find((s) => s.id === "log-2026-05-28-08")!.nonLatinScript).toBe(false);
  });

  it("lists available mornings latest first", () => {
    const r = parseRequest(sampleRequest("2026-05-30"));
    if (!r.ok) throw new Error("sample invalid");
    expect(availableMornings(r.request, "2026-05-30").slice(0, 5)).toEqual([
      "2026-05-30", "2026-05-29", "2026-05-28", "2026-05-27", "2026-05-26",
    ]);
  });
});

describe("available mornings", () => {
  it("resolves year-less prose headings against the feed, not the server clock", () => {
    const r = parseRequest(sampleRequest("2026-05-30"));
    if (!r.ok) throw new Error("sample invalid");
    const mornings = availableMornings(r.request, "2026-12-29");
    expect(mornings[0]).toBe("2026-05-30");
    expect(mornings).toContain("2026-05-28");
    expect(mornings.some((m) => m.startsWith("2027"))).toBe(false);
  });
});
