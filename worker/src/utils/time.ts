/**
 * Timezone, ISO-8601 week, DST-safe local midnight, and schedule window helpers.
 * Uses cached `Intl.DateTimeFormat` instances with zero external dependencies.
 */

import type { PeriodType } from "../types";

export const DEFAULT_TIMEZONE = "Europe/Madrid";

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** ISO/Python weekday index: `0 = Monday .. 6 = Sunday`. */
  weekday: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(tzName: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(tzName);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tzName,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(tzName, formatter);
  }
  return formatter;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

/**
 * Project a UTC epoch millisecond timestamp into local date/time components in `tzName`.
 * `weekday` follows Python `datetime.weekday()`: `0 = Monday .. 6 = Sunday`.
 */
export function getLocalParts(
  epochMs: number,
  tzName: string = DEFAULT_TIMEZONE,
): LocalDateTimeParts {
  const parts = getFormatter(tzName).formatToParts(new Date(epochMs));

  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour": {
        const rawHour = Number(part.value);
        hour = rawHour === 24 ? 0 : rawHour;
        break;
      }
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }

  // Gregorian calendar weekday for (year, month, day): convert JS 0=Sun..6=Sat to 0=Mon..6=Sun
  const utcDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const weekday = (utcDay + 6) % 7;

  return { year, month, day, hour, minute, second, weekday };
}

/**
 * Compute ISO-8601 week-numbering year and week (`1..53`) for a local calendar date.
 */
export function computeIsoWeek(
  year: number,
  month: number,
  day: number,
): { isoYear: number; isoWeek: number } {
  const dateUtcMs = Date.UTC(year, month - 1, day);
  const weekday = (new Date(dateUtcMs).getUTCDay() + 6) % 7; // 0 = Mon .. 6 = Sun
  const thursdayUtcMs = dateUtcMs + (3 - weekday) * MS_PER_DAY;
  const isoYear = new Date(thursdayUtcMs).getUTCFullYear();
  const jan1UtcMs = Date.UTC(isoYear, 0, 1);
  const isoWeek = Math.floor((thursdayUtcMs - jan1UtcMs) / MS_PER_DAY / 7) + 1;
  return { isoYear, isoWeek };
}

/**
 * Compute historical record period keys in `tzName` (1:1 parity with `records.py:compute_period_keys`).
 */
export function computePeriodKeys(
  epochMs: number,
  tzName: string = DEFAULT_TIMEZONE,
): Record<PeriodType, string> {
  const { year, month, day } = getLocalParts(epochMs, tzName);
  const { isoYear, isoWeek } = computeIsoWeek(year, month, day);

  const yyyy = pad4(year);
  const mm = pad2(month);
  const dd = pad2(day);

  return {
    daily: `${yyyy}-${mm}-${dd}`,
    weekly: `${pad4(isoYear)}-W${pad2(isoWeek)}`,
    monthly: `${yyyy}-${mm}`,
    yearly: yyyy,
    all_time: "all",
  };
}

/**
 * Compute the UTC offset (in ms) of `tzName` at instant `utcMs` (`localWallMs - utcMs`).
 */
function getTimezoneOffsetMs(utcMs: number, tzName: string): number {
  const p = getLocalParts(utcMs, tzName);
  const wallAsUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const flooredUtcMs = Math.floor(utcMs / 1000) * 1000;
  return wallAsUtcMs - flooredUtcMs;
}

/**
 * Return the exact UTC epoch milliseconds of `00:00:00.000` in `tzName` for the local calendar date
 * of `epochMs`, handling 23-hour spring-forward and 25-hour autumn fall-back DST days accurately.
 */
export function getLocalDayStartUtcMs(
  epochMs: number,
  tzName: string = DEFAULT_TIMEZONE,
): number {
  const { year, month, day } = getLocalParts(epochMs, tzName);
  const targetWallUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);

  const guess1 = targetWallUtcMs - getTimezoneOffsetMs(targetWallUtcMs, tzName);
  const guess2 = targetWallUtcMs - getTimezoneOffsetMs(guess1, tzName);

  let candidate = guess2;
  if (guess1 !== guess2) {
    const p2 = getLocalParts(guess2, tzName);
    const isSameDay2 = p2.year === year && p2.month === month && p2.day === day;
    candidate = isSameDay2 ? guess2 : Math.max(guess1, guess2);
  }

  // If a timezone ever fell back right at 00:00 (ambiguous midnight), prefer the earlier 00:00 instant.
  const earlierCandidate = candidate - MS_PER_HOUR;
  const earlierParts = getLocalParts(earlierCandidate, tzName);
  if (
    earlierParts.year === year &&
    earlierParts.month === month &&
    earlierParts.day === day &&
    earlierParts.hour === 0 &&
    earlierParts.minute === 0 &&
    earlierParts.second === 0
  ) {
    return earlierCandidate;
  }

  return candidate;
}

/**
 * Truncate a UTC epoch millisecond timestamp to the start of its UTC hour bucket.
 */
export function getUtcHourBucketMs(epochMs: number): number {
  return Math.floor(epochMs / MS_PER_HOUR) * MS_PER_HOUR;
}

/**
 * Serialize a UTC epoch millisecond timestamp to an ISO-8601 UTC string (`YYYY-MM-DDTHH:mm:ss.sssZ`).
 */
export function toIsoTimestamp(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

/**
 * Return true when `epochMs` in `tzName` matches a schedule's recurrence mode
 * (`daily`, `weekdays` Mon-Fri, `weekends` Sat-Sun).
 */
export function dayMatchesMode(
  epochMs: number,
  daysMode: string,
  tzName: string = DEFAULT_TIMEZONE,
): boolean {
  if (daysMode === "daily") {
    return true;
  }
  const { weekday } = getLocalParts(epochMs, tzName);
  if (daysMode === "weekdays") {
    return weekday < 5;
  }
  if (daysMode === "weekends") {
    return weekday >= 5;
  }
  return false;
}

function formatSecondsOfDay(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

/**
 * Compute `(localDate, windowStart, nowTime)` in local wall time, clamping `windowStart`
 * at `"00:00:00"` when the lookback window crosses midnight (1:1 parity with `scheduler.py`).
 */
export function computeDueWindow(
  epochMs: number,
  windowMinutes: number = 15,
  tzName: string = DEFAULT_TIMEZONE,
): { localDate: string; windowStart: string; nowTime: string } {
  const { year, month, day, hour, minute, second } = getLocalParts(epochMs, tzName);
  const localDate = `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
  const nowSeconds = hour * 3600 + minute * 60 + second;
  const lookbackSeconds = Math.max(0, Math.floor(windowMinutes * 60));
  const startSeconds = Math.max(0, nowSeconds - lookbackSeconds);

  return {
    localDate,
    windowStart: formatSecondsOfDay(startSeconds),
    nowTime: formatSecondsOfDay(nowSeconds),
  };
}

/**
 * Format an epoch millisecond timestamp in `tzName` as `DD/MM/YYYY HH:MM`, `DD/MM HH:MM`, or `HH:MM`.
 */
export function formatLocalDateTime(
  epochMs: number,
  tzName: string = DEFAULT_TIMEZONE,
  includeDate: boolean = true,
  includeYear: boolean = true,
): string {
  const { year, month, day, hour, minute } = getLocalParts(epochMs, tzName);
  const hm = `${pad2(hour)}:${pad2(minute)}`;
  if (!includeDate) {
    return hm;
  }
  if (!includeYear) {
    return `${pad2(day)}/${pad2(month)} ${hm}`;
  }
  return `${pad2(day)}/${pad2(month)}/${pad4(year)} ${hm}`;
}
