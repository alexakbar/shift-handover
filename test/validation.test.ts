import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { FakeGenerator } from "../src/llm/fake.js";
import { parseRequest } from "../src/contract.js";
import { sampleRequest } from "./helpers.js";

const app = createApp({ generator: new FakeGenerator(), rateLimitPerMinute: 1000 });
const post = (body: string | object, type = "application/json") =>
  request(app).post("/handover").set("Content-Type", type).send(typeof body === "string" ? body : JSON.stringify(body));

const base = () => sampleRequest("2026-05-30");

describe("request validation", () => {
  it("accepts the sample request", () => {
    const r = parseRequest(base());
    expect(r.ok).toBe(true);
  });

  it("rejects malformed JSON with invalid_json", async () => {
    const res = await post('{"hotel": ');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_json");
    expect(res.body.items).toBeUndefined();
    expect(res.headers["x-request-id"]).toBeTruthy();
  });

  it("rejects a non-JSON body", async () => {
    const res = await post("hello there", "text/plain");
    expect(res.status).toBe(400);
  });

  it("rejects a JSON array body", async () => {
    const res = await post([]);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_request");
  });

  it("rejects a missing field", async () => {
    const { proseText: _omit, ...rest } = base();
    const res = await post(rest);
    expect(res.status).toBe(400);
    expect(res.body.issues.map((i: { path: string }) => i.path)).toContain("proseText");
  });

  it("rejects wrong types", async () => {
    const res = await post({ ...base(), events: "none" });
    expect(res.status).toBe(400);
    const res2 = await post({ ...base(), events: [{ ...base().events[0], room: 204 }] });
    expect(res2.status).toBe(400);
    expect(res2.body.issues[0].path).toBe("events.0.room");
  });

  it("rejects invalid morning dates", async () => {
    for (const morningDate of ["2026-02-30", "2026-13-01", "30-05-2026", ""]) {
      const res = await post({ ...base(), morningDate });
      expect(res.status, morningDate).toBe(400);
    }
  });

  it("rejects timestamps without an offset or with an impossible date", async () => {
    const e = base().events[0]!;
    for (const timestamp of ["2026-05-26T00:20:00", "2026-02-30T00:20:00+08:00", "yesterday"]) {
      const res = await post({ ...base(), events: [{ ...e, timestamp }] });
      expect(res.status, timestamp).toBe(400);
      expect(res.body.issues[0].path).toBe("events.0.timestamp");
    }
  });

  it("rejects an invalid timezone", async () => {
    const res = await post({ ...base(), hotel: { id: "x", timezone: "Asia/Singapore" } });
    expect(res.status).toBe(400);
  });

  it("deduplicates identical duplicate IDs with a warning", () => {
    const e = base().events[0]!;
    const r = parseRequest({ ...base(), events: [e, e] });
    expect(r.ok && r.request.events.length).toBe(1);
    expect(r.ok && r.warnings[0]).toMatch(/identical/);
  });

  it("rejects conflicting duplicate IDs", async () => {
    const e = base().events[0]!;
    const res = await post({ ...base(), events: [e, { ...e, description: "different" }] });
    expect(res.status).toBe(400);
    expect(res.body.issues[0].message).toMatch(/duplicate id/);
  });
});
