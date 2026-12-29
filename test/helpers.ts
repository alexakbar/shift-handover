import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

export const sampleEvents = JSON.parse(readFileSync(`${root}data/events.json`, "utf8")) as {
  hotel: { id: string; name: string; timezone: string };
  events: Record<string, unknown>[];
};
export const sampleProse = readFileSync(`${root}data/night-logs.md`, "utf8");

export function sampleRequest(morningDate: string) {
  return { hotel: sampleEvents.hotel, events: sampleEvents.events, proseText: sampleProse, morningDate };
}
