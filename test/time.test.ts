import { describe, expect, it } from "vitest";
import { addDays, cutoff, formatLocalIso, localLabel, parseDate, parseOffset, parseTimestamp, shiftMorning } from "../src/time.js";

const SG = 8 * 60;

describe("time", () => {
  it("cutoff for 2026-05-30 at +08:00 is 2026-05-29T23:00Z", () => {
    expect(new Date(cutoff("2026-05-30", SG)).toISOString()).toBe("2026-05-29T23:00:00.000Z");
  });

  it("assigns a 23:14 event to the next morning", () => {
    expect(shiftMorning(parseTimestamp("2026-05-25T23:14:00+08:00")!, SG)).toBe("2026-05-26");
  });

  it("treats 07:00:00 as inclusive and 07:00:01 as the next morning", () => {
    expect(shiftMorning(parseTimestamp("2026-05-30T07:00:00+08:00")!, SG)).toBe("2026-05-30");
    expect(shiftMorning(parseTimestamp("2026-05-30T07:00:01+08:00")!, SG)).toBe("2026-05-31");
  });

  it("converts Z and other offsets to absolute time first", () => {
    // 22:30Z on 29 May = 06:30 on 30 May in Singapore
    expect(shiftMorning(parseTimestamp("2026-05-29T22:30:00Z")!, SG)).toBe("2026-05-30");
    expect(shiftMorning(parseTimestamp("2026-05-29T23:30:00Z")!, SG)).toBe("2026-05-31");
    expect(parseTimestamp("2026-05-30T00:45:00+08:00")).toBe(parseTimestamp("2026-05-29T16:45:00Z"));
  });

  it("rejects impossible dates and accepts leap days", () => {
    expect(parseDate("2026-02-30")).toBeNull();
    expect(parseDate("2026-13-01")).toBeNull();
    expect(parseDate("2026-5-30")).toBeNull();
    expect(parseDate("2028-02-29")).toEqual({ year: 2028, month: 2, day: 29 });
    expect(parseDate("2027-02-29")).toBeNull();
  });

  it("requires an offset and valid components on timestamps", () => {
    expect(parseTimestamp("2026-05-30T00:45:00")).toBeNull();
    expect(parseTimestamp("2026-02-30T00:45:00+08:00")).toBeNull();
    expect(parseTimestamp("2026-05-30T24:00:00+08:00")).toBeNull();
    expect(parseTimestamp("2026-05-30 00:45:00+08:00")).toBeNull();
    expect(parseTimestamp("2026-05-30T00:45+08:00")).not.toBeNull();
    expect(parseTimestamp("2026-05-30T00:45:00.123Z")).not.toBeNull();
  });

  it("parses offsets", () => {
    expect(parseOffset("+08:00")).toBe(480);
    expect(parseOffset("-05:30")).toBe(-330);
    expect(parseOffset("08:00")).toBeNull();
    expect(parseOffset("+15:00")).toBeNull();
  });

  it("formats local labels and ISO strings", () => {
    const t = parseTimestamp("2026-05-30T00:45:00+08:00")!;
    expect(localLabel(t, SG)).toBe("Sat 30 May 00:45");
    expect(formatLocalIso(cutoff("2026-05-30", SG), SG)).toBe("2026-05-30T07:00:00+08:00");
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
  });
});
