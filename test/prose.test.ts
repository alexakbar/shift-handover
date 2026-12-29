import { describe, expect, it } from "vitest";
import { headingMorning, parseProse } from "../src/prose.js";
import { sampleProse } from "./helpers.js";

describe("prose parsing", () => {
  it("parses the sample into one night ending 28 May with 11 verbatim excerpts", () => {
    const r = parseProse(sampleProse, "2026-05-30");
    expect(r.nights).toHaveLength(1);
    expect(r.nights[0]!.shiftMorning).toBe("2026-05-28");
    expect(r.excerpts).toHaveLength(11);
    expect(r.excerpts.map((x) => x.id)).toEqual(
      Array.from({ length: 11 }, (_, i) => `log-2026-05-28-${String(i + 1).padStart(2, "0")}`),
    );
    for (const x of r.excerpts) expect(sampleProse).toContain(x.text);
    expect(r.excerpts[7]!.text).toMatch(/^309 — the guy with the deposit issue/);
    expect(r.excerpts[9]!.text).toMatch(/^208 房的客人/);
    expect(r.warnings).toEqual([]);
  });

  it("ignores the preamble before the first dated heading", () => {
    const r = parseProse(sampleProse, "2026-05-30");
    expect(r.excerpts.some((x) => x.text.includes("Some nights the front-desk system"))).toBe(false);
  });

  it("produces stable IDs across runs", () => {
    expect(parseProse(sampleProse, "2026-05-29").excerpts.map((x) => x.id)).toEqual(
      parseProse(sampleProse, "2026-05-30").excerpts.map((x) => x.id),
    );
  });

  it("assumes undated prose covers the requested night and warns", () => {
    const r = parseProse("Lobby light flickering.\n\nGuest in 101 asked for late checkout.", "2026-05-30");
    expect(r.undated).toBe(true);
    expect(r.excerpts.map((x) => x.id)).toEqual(["log-2026-05-30-01", "log-2026-05-30-02"]);
    expect(r.warnings[0]).toMatch(/no dated heading/);
  });

  it("splits multiple nights and numbers excerpts per night", () => {
    const text = "## Night of Fri 29 May\n- a\n- b\n\n## Morning of Sun 31 May\nc\n";
    const r = parseProse(text, "2026-05-31");
    expect(r.excerpts.map((x) => [x.id, x.text])).toEqual([
      ["log-2026-05-30-01", "a"],
      ["log-2026-05-30-02", "b"],
      ["log-2026-05-31-01", "c"],
    ]);
  });

  it("keeps multi-line list items whole and handles CRLF", () => {
    const r = parseProse("## Night of 27 May 2026\r\n- first line\r\n  continues here\r\n- second\r\n", "2026-05-28");
    expect(r.excerpts.map((x) => x.text)).toEqual(["first line\n  continues here", "second"]);
  });

  it("reads heading dates", () => {
    expect(headingMorning("Night of Wed 27 May → morning Thu 28 May", "2026-05-30")!.shiftMorning).toBe("2026-05-28");
    expect(headingMorning("Night of 2026-05-27", "2026-05-30")!.shiftMorning).toBe("2026-05-28");
    expect(headingMorning("May 29, 2026 night shift", "2026-05-30")!.shiftMorning).toBe("2026-05-30");
    expect(headingMorning("Notes", "2026-05-30")).toBeNull();
    expect(headingMorning("Night of Mon 27 May", "2026-05-30")!.warnings[0]).toMatch(/does not match/);
    // Year missing: the closest year to the requested morning wins.
    expect(headingMorning("Night of 31 Dec", "2027-01-01")!.shiftMorning).toBe("2027-01-01");
  });
});

describe("prose parsing performance", () => {
  it("parses pathological heading lines in linear time", async () => {
    const { headingText } = await import("../src/prose.js");
    expect(headingText("## Night of 27 May ##")).toBe("Night of 27 May");
    expect(headingText("# C# notes")).toBe("C# notes");
    expect(headingText("#hashtag")).toBeNull();
    const attacks = [
      `# a${" ".repeat(100_000)}x`,
      `# a${"#".repeat(100_000)}`,
      `## ${" \t".repeat(50_000)}`,
    ];
    for (const text of attacks) {
      const t0 = performance.now();
      parseProse(text, "2026-05-30");
      expect(performance.now() - t0).toBeLessThan(200);
    }
  });
});
