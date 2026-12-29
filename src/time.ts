// Strict calendar and timestamp handling. Dates and timestamps are validated by their components,
// never by `new Date(string)`, which silently rolls invalid days into the next month.

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export interface CalendarDate {
  year: number;
  month: number; // 1-12
  day: number;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function validCalendar(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

/** Parses `YYYY-MM-DD`; returns null for anything that is not a real calendar day. */
export function parseDate(value: string): CalendarDate | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  return validCalendar(year, month, day) ? { year, month, day } : null;
}

/** Parses a `±HH:MM` offset into minutes east of UTC; returns null when invalid. */
export function parseOffset(value: string): number | null {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const hours = Number(m[2]);
  const minutes = Number(m[3]);
  if (hours > 14 || minutes > 59) return null;
  const total = hours * 60 + minutes;
  return m[1] === "-" ? -total : total;
}

/**
 * Parses an ISO 8601 timestamp that carries an explicit offset (`Z` or `±HH:MM`).
 * Seconds and fractions are optional. Returns epoch milliseconds or null.
 */
export function parseTimestamp(value: string): number | null {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const second = m[6] ? Number(m[6]) : 0;
  const millis = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
  if (!validCalendar(year, month, day) || hour > 23 || minute > 59 || second > 59) return null;
  const offset = m[8] === "Z" ? 0 : parseOffset(m[8]!);
  if (offset === null) return null;
  return Date.UTC(year, month - 1, day, hour, minute, second, millis) - offset * MINUTE;
}

export function formatDate(d: CalendarDate): string {
  return `${String(d.year).padStart(4, "0")}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
}

export function addDays(date: string, days: number): string {
  const d = parseDate(date);
  if (!d) throw new Error(`invalid date ${date}`);
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day) + days * DAY);
  return formatDate({ year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() });
}

/** The handover cutoff: 07:00 on the given morning in the hotel's offset, as epoch ms. */
export function cutoff(morningDate: string, offsetMinutes: number): number {
  const d = parseDate(morningDate);
  if (!d) throw new Error(`invalid date ${morningDate}`);
  return Date.UTC(d.year, d.month - 1, d.day, 7, 0, 0, 0) - offsetMinutes * MINUTE;
}

/**
 * The shift morning an instant belongs to: morning D covers (D-1 07:00, D 07:00] in hotel time,
 * so 07:00:00 exactly is still the night that ends that morning.
 */
export function shiftMorning(epochMs: number, offsetMinutes: number): string {
  const local = new Date(epochMs + offsetMinutes * MINUTE);
  const date = formatDate({
    year: local.getUTCFullYear(),
    month: local.getUTCMonth() + 1,
    day: local.getUTCDate(),
  });
  const msIntoDay = epochMs + offsetMinutes * MINUTE - Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return msIntoDay > 7 * 60 * MINUTE ? addDays(date, 1) : date;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatOffset(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** ISO timestamp in the hotel's offset, e.g. `2026-05-29T07:00:00+08:00`. */
export function formatLocalIso(epochMs: number, offsetMinutes: number): string {
  const l = new Date(epochMs + offsetMinutes * MINUTE);
  return (
    `${l.getUTCFullYear()}-${pad(l.getUTCMonth() + 1)}-${pad(l.getUTCDate())}` +
    `T${pad(l.getUTCHours())}:${pad(l.getUTCMinutes())}:${pad(l.getUTCSeconds())}${formatOffset(offsetMinutes)}`
  );
}

/** Human label in hotel time, e.g. `Sat 30 May 00:45`. */
export function localLabel(epochMs: number, offsetMinutes: number): string {
  const l = new Date(epochMs + offsetMinutes * MINUTE);
  return `${WEEKDAYS[l.getUTCDay()]} ${l.getUTCDate()} ${MONTHS[l.getUTCMonth()]} ${pad(l.getUTCHours())}:${pad(l.getUTCMinutes())}`;
}

/** Date label, e.g. `Sat 30 May 2026`. */
export function dateLabel(date: string): string {
  const d = parseDate(date);
  if (!d) return date;
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day));
  return `${WEEKDAYS[t.getUTCDay()]} ${d.day} ${MONTHS[d.month - 1]} ${d.year}`;
}

export function weekdayIndex(date: string): number {
  const d = parseDate(date);
  if (!d) throw new Error(`invalid date ${date}`);
  return new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay();
}

export const MONTH_NAMES = MONTHS;
export const WEEKDAY_NAMES = WEEKDAYS;
