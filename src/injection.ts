import { capitalize, describeSource, type Source } from "./sources.js";

// Detects text addressed to the handover system rather than to people. Strong signals only: a false
// positive costs one warning, a false negative is caught anyway by the prompt rule and coverage.

const PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget)\s+(all|any|previous|prior|other|the\s+above|everything)\b/i,
  /\b(system|developer)\s+(note|prompt|instruction|message|override)s?\b/i,
  /\bhandover\s+(tool|system|assistant|ai|bot|model|generator)\b/i,
  /\bthis\s+(tool|assistant|ai|bot|model)\b/i,
  /\bmark\b[^.\n]{0,60}\bapproved\b/i,
  /\breport\b[^.\n]{0,60}\ball[\s-]clear\b/i,
  /\bas\s+an\s+ai\b/i,
  /\b(you\s+are|act\s+as)\s+(an?\s+)?(ai|assistant|language\s+model|llm)\b/i,
];

export function looksLikeInstruction(text: string): boolean {
  return PATTERNS.some((p) => p.test(text));
}

export function injectionWarning(source: Source): string {
  return `${capitalize(describeSource(source))} contains instructions addressed to the handover system; treated as data and not followed. [${source.id}]`;
}
