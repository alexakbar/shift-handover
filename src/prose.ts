// Free-text night log -> night sections -> verbatim excerpts.
// Generic on purpose: it knows markdown structure and date phrases, nothing about this hotel.

import { addDays, formatDate, parseDate, weekdayIndex, MONTH_NAMES, WEEKDAY_NAMES } from "./time.js";

export interface ProseExcerpt {
  id: string;
  text: string; // verbatim substring of the (line-ending normalized) input
  shiftMorning: string;
  night: string; // heading text, or a note when the log had no dated heading
  sectionIndex: number;
  order: number; // position within the whole log
}

export interface ProseResult {
  excerpts: ProseExcerpt[];
  nights: { shiftMorning: string; label: string; excerpts: number }[];
  undated: boolean;
  warnings: string[];
}

const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const WEEKDAY_RE = "(mon|tue|wed|thu|fri|sat|sun)[a-z]*\\.?,?";
// "Wed 27 May", "27 May 2026", "Wed, 27th May"
const DAY_MONTH = new RegExp(`(?:\\b${WEEKDAY_RE}\\s+)?\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_RE}\\b\\.?(?:,?\\s+(\\d{4}))?`, "gi");
// "Wed May 27", "May 27, 2026"
const MONTH_DAY = new RegExp(`(?:\\b${WEEKDAY_RE}\\s+)?\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?`, "gi");
const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;

interface FoundDate {
  index: number;
  date: string;
  weekdayMismatch: boolean;
  raw: string;
}

function monthIndex(token: string): number {
  return MONTH_NAMES.findIndex((m) => token.toLowerCase().startsWith(m.toLowerCase())) + 1;
}

function weekdayFromToken(token: string | undefined): number | null {
  if (!token) return null;
  const i = WEEKDAY_NAMES.findIndex((d) => token.toLowerCase().startsWith(d.toLowerCase()));
  return i >= 0 ? i : null;
}

/** Picks the year that puts day/month closest to the reference date. */
function resolveYear(month: number, day: number, reference: string): string | null {
  const ref = parseDate(reference)!;
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const year of [ref.year - 1, ref.year, ref.year + 1]) {
    const candidate = formatDate({ year, month, day });
    if (!parseDate(candidate)) continue;
    const distance = Math.abs(Date.UTC(year, month - 1, day) - Date.UTC(ref.year, ref.month - 1, ref.day));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
}

function findDates(text: string, reference: string): FoundDate[] {
  const found: FoundDate[] = [];
  const push = (index: number, raw: string, year: string | undefined, month: number, day: number, weekday: string | undefined) => {
    const date = year ? formatDate({ year: Number(year), month, day }) : resolveYear(month, day, reference);
    if (!date || !parseDate(date)) return;
    const wd = weekdayFromToken(weekday);
    found.push({ index, raw, date, weekdayMismatch: wd !== null && wd !== weekdayIndex(date) });
  };
  for (const m of text.matchAll(DAY_MONTH)) push(m.index, m[0], m[4], monthIndex(m[3]!), Number(m[2]), m[1]);
  for (const m of text.matchAll(MONTH_DAY)) push(m.index, m[0], m[4], monthIndex(m[2]!), Number(m[3]), m[1]);
  for (const m of text.matchAll(ISO_DATE)) {
    const date = `${m[1]}-${m[2]}-${m[3]}`;
    if (parseDate(date)) found.push({ index: m.index, raw: m[0], date, weekdayMismatch: false });
  }
  // Overlapping matches (e.g. "27 May 2026" seen by two patterns) collapse to the earliest start.
  found.sort((a, b) => a.index - b.index);
  return found.filter((f, i) => i === 0 || f.index >= found[i - 1]!.index + found[i - 1]!.raw.length);
}

/**
 * Decides which shift morning a heading describes. "morning <date>" names it directly; otherwise
 * the first date is the night's start and the morning is the next day.
 */
export function headingMorning(heading: string, reference: string): { shiftMorning: string; warnings: string[] } | null {
  const dates = findDates(heading, reference);
  if (!dates.length) return null;
  const warnings = dates
    .filter((d) => d.weekdayMismatch)
    .map((d) => `Night log heading "${heading}": weekday in "${d.raw.trim()}" does not match ${d.date}.`);
  const morningIdx = heading.toLowerCase().search(/\bmorning\b/);
  if (morningIdx >= 0) {
    const after = dates.find((d) => d.index > morningIdx);
    if (after) return { shiftMorning: after.date, warnings };
  }
  return { shiftMorning: addDays(dates[0]!.date, 1), warnings };
}

const HEADING_PREFIX = /^#{1,6}[ \t]+/;

/**
 * Markdown ATX heading text, or null. Linear on purpose: a backtracking regex here was a ReDoS
 * (a long heading line of spaces blocked the event loop for hours).
 */
export function headingText(line: string): string | null {
  const prefix = HEADING_PREFIX.exec(line);
  if (!prefix) return null;
  let end = line.length;
  while (end > prefix[0].length && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  let hashes = end;
  while (hashes > prefix[0].length && line[hashes - 1] === "#") hashes--;
  // A closing run of '#' counts only when separated by whitespace (or it is the whole text).
  if (hashes < end && (hashes === prefix[0].length || line[hashes - 1] === " " || line[hashes - 1] === "\t")) end = hashes;
  return line.slice(prefix[0].length, end).trim();
}
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,3}[.)])\s+/;

interface Line {
  text: string;
  start: number; // offset in the normalized input
}

/** Splits section lines into excerpts: one per list item, one per paragraph. */
function blocksToExcerpts(lines: Line[], source: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let current: { start: number; end: number; list: boolean } | null = null;
  const flush = () => {
    if (current) spans.push({ start: current.start, end: current.end });
    current = null;
  };
  for (const line of lines) {
    if (!line.text.trim() || RULE.test(line.text) || headingText(line.text) !== null) {
      flush();
      continue;
    }
    const item = LIST_ITEM.exec(line.text);
    if (item) {
      flush();
      current = { start: line.start + item[0].length, end: line.start + line.text.length, list: true };
    } else if (current) {
      current.end = line.start + line.text.length;
    } else {
      current = { start: line.start, end: line.start + line.text.length, list: false };
    }
  }
  flush();
  return spans
    .map(({ start, end }) => {
      const raw = source.slice(start, end);
      const lead = raw.length - raw.trimStart().length;
      return { start: start + lead, end: start + raw.trimEnd().length };
    })
    .filter((s) => s.end > s.start);
}

export function normalizeProse(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function parseProse(input: string, morningDate: string): ProseResult {
  const text = normalizeProse(input);
  const result: ProseResult = { excerpts: [], nights: [], undated: false, warnings: [] };
  if (!text.trim()) return result;

  const lines: Line[] = [];
  let offset = 0;
  for (const raw of text.split("\n")) {
    lines.push({ text: raw, start: offset });
    offset += raw.length + 1;
  }

  const sections: { morning: string; label: string; lines: Line[] }[] = [];
  let current: { morning: string; label: string; lines: Line[] } | null = null;
  for (const line of lines) {
    const h = line.text.length <= 500 ? headingText(line.text) : null;
    const dated = h ? headingMorning(h, morningDate) : null;
    if (h && dated) {
      result.warnings.push(...dated.warnings);
      current = { morning: dated.shiftMorning, label: h, lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }

  if (!sections.length) {
    result.undated = true;
    result.warnings.push(
      `The free-text log has no dated heading; it was assumed to cover the night ending ${morningDate}. Verify this.`,
    );
    sections.push({ morning: morningDate, label: `Undated free-text log (assumed night ending ${morningDate})`, lines });
  }

  const counters = new Map<string, number>();
  sections.forEach((section, sectionIndex) => {
    const spans = blocksToExcerpts(section.lines, text);
    let count = 0;
    for (const span of spans) {
      const n = (counters.get(section.morning) ?? 0) + 1;
      counters.set(section.morning, n);
      count++;
      result.excerpts.push({
        id: `log-${section.morning}-${String(n).padStart(2, "0")}`,
        text: text.slice(span.start, span.end),
        shiftMorning: section.morning,
        night: section.label,
        sectionIndex,
        order: result.excerpts.length,
      });
    }
    result.nights.push({ shiftMorning: section.morning, label: section.label, excerpts: count });
  });
  return result;
}
