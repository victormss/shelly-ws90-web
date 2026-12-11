/**
 * Offline PostgreSQL / TimescaleDB export converter to Cloudflare D1 SQL batches.
 *
 * Converts `.json` or `.csv` exports of `weather_data`, `weather_records`,
 * `telegram_users`, `telegram_alerts`, and `telegram_schedules` into idempotent,
 * single-line SQL batch files (`batch_01.sql`, `batch_02.sql`, ...) that respect:
 *   1. D1's <= 100 values/parameters per statement limit (<= 8 rows per INSERT,
 *      capped at 4 rows for 23-column aggregate tables).
 *   2. Cloudflare D1 Free's 100,000 `rows_written`/day quota (`maxWritesPerBatch`
 *      defaults to 85,000 estimated writes, accounting for secondary indexes on
 *      `telegram_alerts` [3x] and `telegram_schedules` [4x]).
 *   3. Recomputed `hourly_weather_stats` (UTC hour buckets) and `daily_weather_stats`
 *      (DST-safe local midnight in `Europe/Madrid`), plus automatic backfill/merge
 *      of `weather_records`.
 *
 * CLI usage:
 *   node scripts/migrate-postgres-to-d1.mjs --input-dir <dir> --output-dir <dir> [--tz Europe/Madrid] [--max-writes-per-batch 85000]
 */

export const DEFAULT_TIMEZONE = "Europe/Madrid";
export const DEFAULT_MAX_WRITES_PER_BATCH = 85_000;
export const MAX_ROWS_PER_INSERT = 8;
export const MAX_VALUES_PER_STATEMENT = 100;

/**
 * Estimated D1 `rows_written` per inserted/replaced row for each table in `0001_init.sql`.
 * - Tables with `INTEGER PRIMARY KEY` (rowid alias) or `WITHOUT ROWID` and 0 secondary indexes: 1x
 * - `telegram_alerts`: base table + `idx_telegram_alerts_chat_id` + `idx_telegram_alerts_active`: 3x
 * - `telegram_schedules`: base table + `UNIQUE` index + `idx_telegram_schedules_chat_id` + `idx_telegram_schedules_due`: 4x
 */
export const WRITE_MULTIPLIERS = Object.freeze({
  telegram_users: 1,
  telegram_alerts: 3,
  telegram_schedules: 4,
  weather_data: 1,
  hourly_weather_stats: 1,
  daily_weather_stats: 1,
  weather_records: 1,
});

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

const PERIOD_TYPES = ["daily", "weekly", "monthly", "yearly", "all_time"];
const VALID_PERIOD_SET = new Set(PERIOD_TYPES);
const VALID_STAT_SET = new Set(["min", "max", "sum"]);
const VALID_ALERT_METRICS = new Set(["temperature", "wind_speed", "humidity"]);
const VALID_ALERT_OPERATORS = new Set(["gte", "lte"]);
const VALID_SCHEDULE_MODES = new Set(["daily", "weekdays", "weekends"]);

const MAX_RECORD_METRICS = [
  "temperature",
  "humidity",
  "pressure",
  "wind_speed",
  "wind_gust",
  "rain",
  "uv_index",
  "illuminance",
];
const MIN_RECORD_METRICS = ["temperature", "humidity", "pressure"];
const SUM_RECORD_METRICS = ["rain"];

const WEATHER_DATA_COLUMNS = [
  "ts",
  "temperature",
  "humidity",
  "pressure",
  "wind_speed",
  "wind_direction",
  "wind_gust",
  "rain",
  "uv_index",
  "illuminance",
];

const AGGREGATE_STATS_COLUMNS = [
  "bucket",
  "temp_sum",
  "temp_n",
  "min_temp",
  "max_temp",
  "humidity_sum",
  "humidity_n",
  "min_humidity",
  "max_humidity",
  "pressure_sum",
  "pressure_n",
  "wind_speed_sum",
  "wind_speed_n",
  "max_wind_speed",
  "wind_dir_sum",
  "wind_dir_n",
  "max_wind_gust",
  "rain_sum",
  "rain_n",
  "max_uv_index",
  "illuminance_sum",
  "illuminance_n",
  "sample_count",
];

const WEATHER_RECORDS_COLUMNS = [
  "period_type",
  "period_key",
  "metric",
  "stat_type",
  "value",
  "recorded_at",
  "updated_at",
];

const TELEGRAM_USERS_COLUMNS = [
  "chat_id",
  "username",
  "first_name",
  "is_active",
  "chat_state",
  "chat_state_data",
  "state_updated_at",
  "created_at",
  "updated_at",
];

const TELEGRAM_ALERTS_COLUMNS = [
  "id",
  "chat_id",
  "metric",
  "operator",
  "threshold",
  "enabled",
  "is_triggered",
  "cooldown_minutes",
  "last_triggered_at",
  "created_at",
  "updated_at",
];

const TELEGRAM_SCHEDULES_COLUMNS = [
  "id",
  "chat_id",
  "notify_time",
  "days_mode",
  "enabled",
  "last_sent_date",
  "created_at",
  "updated_at",
];

const PG_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:\s*(Z|[+-]\d{2}(?::?\d{2})?))?$/i;

const NOTIFY_TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:\s*(?:Z|[+-]\d{2}(?::?\d{2})?))?$/i;

const formatterCache = new Map();

function getFormatter(tzName) {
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

function pad2(n) {
  return String(n).padStart(2, "0");
}

function pad4(n) {
  return String(n).padStart(4, "0");
}

/**
 * Project a UTC epoch millisecond timestamp into local date/time components in `tzName`
 * (1:1 parity with `worker/src/utils/time.ts`).
 */
export function getLocalParts(epochMs, tzName = DEFAULT_TIMEZONE) {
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

  const utcDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const weekday = (utcDay + 6) % 7;

  return { year, month, day, hour, minute, second, weekday };
}

/**
 * Compute ISO-8601 week-numbering year and week (`1..53`) for a local calendar date.
 */
export function computeIsoWeek(year, month, day) {
  const dateUtcMs = Date.UTC(year, month - 1, day);
  const weekday = (new Date(dateUtcMs).getUTCDay() + 6) % 7;
  const thursdayUtcMs = dateUtcMs + (3 - weekday) * MS_PER_DAY;
  const isoYear = new Date(thursdayUtcMs).getUTCFullYear();
  const jan1UtcMs = Date.UTC(isoYear, 0, 1);
  const isoWeek = Math.floor((thursdayUtcMs - jan1UtcMs) / MS_PER_DAY / 7) + 1;
  return { isoYear, isoWeek };
}

function buildPeriodKeysFromYmd(year, month, day) {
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
 * Compute historical record period keys in `tzName` (1:1 parity with `worker/src/utils/time.ts`).
 */
export function computePeriodKeys(epochMs, tzName = DEFAULT_TIMEZONE) {
  const { year, month, day } = getLocalParts(epochMs, tzName);
  return buildPeriodKeysFromYmd(year, month, day);
}

function getTimezoneOffsetMs(utcMs, tzName) {
  const p = getLocalParts(utcMs, tzName);
  const wallAsUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const flooredUtcMs = Math.floor(utcMs / 1000) * 1000;
  return wallAsUtcMs - flooredUtcMs;
}

function getLocalDayStartForYmd(year, month, day, tzName) {
  const targetWallUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const guess1 = targetWallUtcMs - getTimezoneOffsetMs(targetWallUtcMs, tzName);
  const guess2 = targetWallUtcMs - getTimezoneOffsetMs(guess1, tzName);

  let candidate = guess2;
  if (guess1 !== guess2) {
    const p2 = getLocalParts(guess2, tzName);
    const isSameDay2 = p2.year === year && p2.month === month && p2.day === day;
    candidate = isSameDay2 ? guess2 : Math.max(guess1, guess2);
  }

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
 * Return the exact UTC epoch milliseconds of `00:00:00.000` in `tzName` for the local
 * calendar date of `epochMs` (DST-safe for 23-hour and 25-hour days).
 */
export function getLocalDayStartUtcMs(epochMs, tzName = DEFAULT_TIMEZONE) {
  const { year, month, day } = getLocalParts(epochMs, tzName);
  return getLocalDayStartForYmd(year, month, day, tzName);
}

/**
 * Truncate a UTC epoch millisecond timestamp to the start of its UTC hour bucket.
 */
export function getUtcHourBucketMs(epochMs) {
  return Math.floor(epochMs / MS_PER_HOUR) * MS_PER_HOUR;
}

/**
 * Fast cached resolver for sorted/clustered timestamps: reuses `(dayStartUtcMs, periodKeys)`
 * while `epochMs` falls within `[dayStartUtcMs, nextDayStartUtcMs)`.
 */
function createLocalDayResolver(tzName) {
  let cachedStart = 0;
  let cachedEnd = 0;
  let cachedInfo = null;

  return function resolveDayInfo(epochMs) {
    if (cachedInfo !== null && epochMs >= cachedStart && epochMs < cachedEnd) {
      return cachedInfo;
    }

    const { year, month, day } = getLocalParts(epochMs, tzName);
    const dayStartUtcMs = getLocalDayStartForYmd(year, month, day, tzName);
    const nextUtcDate = new Date(Date.UTC(year, month - 1, day + 1));
    const nextDayStartUtcMs = getLocalDayStartForYmd(
      nextUtcDate.getUTCFullYear(),
      nextUtcDate.getUTCMonth() + 1,
      nextUtcDate.getUTCDate(),
      tzName,
    );
    const periodKeys = buildPeriodKeysFromYmd(year, month, day);
    const info = { dayStartUtcMs, periodKeys };

    if (epochMs >= dayStartUtcMs && epochMs < nextDayStartUtcMs) {
      cachedStart = dayStartUtcMs;
      cachedEnd = nextDayStartUtcMs;
      cachedInfo = info;
    }

    return info;
  };
}

/**
 * Parse RFC-4180 / PostgreSQL `\copy ... CSV HEADER` content into row objects.
 * Unquoted empty cells, `NULL`, `null`, and `\N` are converted to `null`.
 *
 * @param {string} csvText
 * @returns {Array<Record<string, string | null>>}
 */
export function parseCsv(csvText) {
  if (typeof csvText !== "string") {
    throw new TypeError("CSV input must be a string");
  }

  const input = csvText.startsWith("\uFEFF") ? csvText.slice(1) : csvText;
  if (input.trim() === "") {
    return [];
  }

  /** @type {Array<Array<{ value: string; quoted: boolean }>>} */
  const rawRecords = [];
  /** @type {Array<{ value: string; quoted: boolean }>} */
  let currentRecord = [];
  let field = "";
  let inQuotes = false;
  let fieldQuoted = false;

  const pushField = () => {
    currentRecord.push({ value: field, quoted: fieldQuoted });
    field = "";
    fieldQuoted = false;
  };

  const pushRecordIfNonEmpty = () => {
    const isBlankTrailingLine =
      currentRecord.length === 1 &&
      !currentRecord[0].quoted &&
      currentRecord[0].value === "";
    if (!isBlankTrailingLine && currentRecord.length > 0) {
      rawRecords.push(currentRecord);
    }
    currentRecord = [];
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < input.length && input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field === "" && !fieldQuoted) {
      inQuotes = true;
      fieldQuoted = true;
      continue;
    }

    if (ch === ",") {
      pushField();
      continue;
    }

    if (ch === "\r") {
      if (i + 1 < input.length && input[i + 1] === "\n") {
        i += 1;
      }
      pushField();
      pushRecordIfNonEmpty();
      continue;
    }

    if (ch === "\n") {
      pushField();
      pushRecordIfNonEmpty();
      continue;
    }

    field += ch;
  }

  if (inQuotes) {
    throw new Error("Unterminated quoted field in CSV input");
  }

  if (field !== "" || fieldQuoted || currentRecord.length > 0) {
    pushField();
    pushRecordIfNonEmpty();
  }

  if (rawRecords.length <= 1) {
    return [];
  }

  const headers = rawRecords[0].map((cell) => cell.value.trim());
  const rows = [];

  for (let r = 1; r < rawRecords.length; r++) {
    const record = rawRecords[r];
    /** @type {Record<string, string | null>} */
    const obj = {};

    for (let c = 0; c < headers.length; c++) {
      const header = headers[c];
      if (!header) {
        continue;
      }
      const cell = record[c];
      if (!cell) {
        obj[header] = null;
        continue;
      }
      if (!cell.quoted) {
        const trimmed = cell.value.trim();
        if (
          cell.value === "" ||
          trimmed === "NULL" ||
          trimmed === "null" ||
          trimmed === "\\N"
        ) {
          obj[header] = null;
        } else {
          obj[header] = cell.value;
        }
      } else {
        obj[header] = cell.value;
      }
    }

    rows.push(obj);
  }

  return rows;
}

function isNullishOrEmpty(raw) {
  if (raw === null || raw === undefined) {
    return true;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed === "" || trimmed === "NULL" || trimmed === "\\N";
  }
  return false;
}

/**
 * Convert an ISO-8601 or PostgreSQL `TIMESTAMPTZ` value (`2026-11-25 23:15:00+00`,
 * `2026-11-25 23:15:00.123456+01`, `2026-11-25T23:15:00Z`, or epoch ms) into UTC epoch ms.
 */
export function parsePostgresTimestampMs(raw, fieldName = "timestamp") {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new Error(`Invalid non-finite ${fieldName}: ${String(raw)}`);
    }
    return Math.trunc(raw);
  }

  if (raw instanceof Date) {
    const ms = raw.getTime();
    if (Number.isNaN(ms)) {
      throw new Error(`Invalid Date instance for ${fieldName}`);
    }
    return ms;
  }

  if (typeof raw !== "string") {
    throw new Error(`Missing or invalid ${fieldName}: ${String(raw)}`);
  }

  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error(`Empty timestamp for ${fieldName}`);
  }

  if (/^-?\d+$/.test(trimmed)) {
    return Number(trimmed);
  }

  const match = PG_TIMESTAMP_RE.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const msPart = match[7] ? Number(match[7].slice(0, 3).padEnd(3, "0")) : 0;
    const tzPart = match[8];

    let offsetMinutes = 0;
    if (tzPart && tzPart.toUpperCase() !== "Z") {
      const sign = tzPart[0] === "-" ? -1 : 1;
      const digits = tzPart.slice(1).replace(":", "");
      const tzHours = Number(digits.slice(0, 2));
      const tzMinutes = digits.length >= 4 ? Number(digits.slice(2, 4)) : 0;
      offsetMinutes = sign * (tzHours * 60 + tzMinutes);
    }

    return (
      Date.UTC(year, month - 1, day, hour, minute, second, msPart) -
      offsetMinutes * 60_000
    );
  }

  const fallbackMs = Date.parse(trimmed);
  if (Number.isNaN(fallbackMs)) {
    throw new Error(`Cannot parse timestamp for ${fieldName}: "${raw}"`);
  }
  return fallbackMs;
}

function parseNullableTimestampMs(raw, fieldName) {
  if (isNullishOrEmpty(raw)) {
    return null;
  }
  return parsePostgresTimestampMs(raw, fieldName);
}

/**
 * Convert PostgreSQL / JSON boolean values (`true`/`false`, `t`/`f`, `1`/`0`) to `1` or `0`.
 */
export function parsePostgresBoolean(raw, defaultValue = undefined) {
  if (isNullishOrEmpty(raw)) {
    if (defaultValue !== undefined) {
      return defaultValue ? 1 : 0;
    }
    throw new Error("Expected boolean value but received null/empty");
  }

  if (typeof raw === "boolean") {
    return raw ? 1 : 0;
  }

  if (typeof raw === "number") {
    if (raw === 1) return 1;
    if (raw === 0) return 0;
    throw new Error(`Invalid numeric boolean: ${raw}`);
  }

  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (["true", "t", "1", "yes", "y", "on"].includes(normalized)) {
      return 1;
    }
    if (["false", "f", "0", "no", "n", "off"].includes(normalized)) {
      return 0;
    }
  }

  throw new Error(`Invalid boolean representation: ${String(raw)}`);
}

/**
 * Normalize a PostgreSQL `TIME` string (`8:05`, `08:05`, `08:05:00`, `08:05:00.000000`)
 * to fixed 8-character `'HH:MM:SS'`.
 */
export function normalizeNotifyTime(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`Invalid notify_time: ${String(raw)}`);
  }

  const match = NOTIFY_TIME_RE.exec(raw.trim());
  if (!match) {
    throw new Error(`Cannot parse notify_time "${raw}" as HH:MM[:SS]`);
  }

  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = match[3] !== undefined ? Number(match[3]) : 0;

  if (h < 0 || h > 23 || m < 0 || m > 59 || s < 0 || s > 59) {
    throw new Error(`Out-of-range notify_time "${raw}"`);
  }

  return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

function normalizeDateString(raw) {
  if (isNullishOrEmpty(raw)) {
    return null;
  }
  const trimmed = String(raw).trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid YYYY-MM-DD date string: "${raw}"`);
  }
  return match[1];
}

function normalizeJsonText(raw, fieldName) {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed === "NULL" || trimmed === "\\N") {
      return null;
    }
    try {
      return JSON.stringify(JSON.parse(trimmed));
    } catch (err) {
      throw new Error(
        `Invalid JSON in ${fieldName}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (typeof raw === "object") {
    return JSON.stringify(raw);
  }
  throw new Error(`Unsupported value type for JSON column ${fieldName}`);
}

function parseNullableFloat(raw, fieldName) {
  if (isNullishOrEmpty(raw)) {
    return null;
  }
  const num = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid float for ${fieldName}: "${String(raw)}"`);
  }
  return Object.is(num, -0) ? 0 : num;
}

function parseRequiredFloat(raw, fieldName) {
  const val = parseNullableFloat(raw, fieldName);
  if (val === null) {
    throw new Error(`Missing required float for ${fieldName}`);
  }
  return val;
}

function parseRequiredInt(raw, fieldName) {
  if (isNullishOrEmpty(raw)) {
    throw new Error(`Missing required integer for ${fieldName}`);
  }
  const num = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || !Number.isSafeInteger(num)) {
    throw new Error(`Invalid safe integer for ${fieldName}: "${String(raw)}"`);
  }
  return num;
}

function parseNullableText(raw) {
  if (raw === null || raw === undefined) {
    return null;
  }
  const str = String(raw);
  return str === "" ? null : str;
}

function parseRequiredText(raw, fieldName) {
  if (isNullishOrEmpty(raw)) {
    throw new Error(`Missing required text for ${fieldName}`);
  }
  return String(raw).trim();
}

function createEmptyStatsBucket(bucket) {
  return {
    bucket,
    temp_sum: 0,
    temp_n: 0,
    min_temp: null,
    max_temp: null,
    humidity_sum: 0,
    humidity_n: 0,
    min_humidity: null,
    max_humidity: null,
    pressure_sum: 0,
    pressure_n: 0,
    wind_speed_sum: 0,
    wind_speed_n: 0,
    max_wind_speed: null,
    wind_dir_sum: 0,
    wind_dir_n: 0,
    max_wind_gust: null,
    rain_sum: 0,
    rain_n: 0,
    max_uv_index: null,
    illuminance_sum: 0,
    illuminance_n: 0,
    sample_count: 0,
  };
}

function accumulateReadingIntoBucket(acc, reading) {
  acc.sample_count += 1;

  if (reading.temperature !== null) {
    const v = reading.temperature;
    acc.temp_sum += v;
    acc.temp_n += 1;
    acc.min_temp = acc.min_temp === null ? v : Math.min(acc.min_temp, v);
    acc.max_temp = acc.max_temp === null ? v : Math.max(acc.max_temp, v);
  }

  if (reading.humidity !== null) {
    const v = reading.humidity;
    acc.humidity_sum += v;
    acc.humidity_n += 1;
    acc.min_humidity = acc.min_humidity === null ? v : Math.min(acc.min_humidity, v);
    acc.max_humidity = acc.max_humidity === null ? v : Math.max(acc.max_humidity, v);
  }

  if (reading.pressure !== null) {
    acc.pressure_sum += reading.pressure;
    acc.pressure_n += 1;
  }

  if (reading.wind_speed !== null) {
    const v = reading.wind_speed;
    acc.wind_speed_sum += v;
    acc.wind_speed_n += 1;
    acc.max_wind_speed = acc.max_wind_speed === null ? v : Math.max(acc.max_wind_speed, v);
  }

  if (reading.wind_direction !== null) {
    acc.wind_dir_sum += reading.wind_direction;
    acc.wind_dir_n += 1;
  }

  if (reading.wind_gust !== null) {
    const v = reading.wind_gust;
    acc.max_wind_gust = acc.max_wind_gust === null ? v : Math.max(acc.max_wind_gust, v);
  }

  if (reading.rain !== null) {
    acc.rain_sum += reading.rain;
    acc.rain_n += 1;
  }

  if (reading.uv_index !== null) {
    const v = reading.uv_index;
    acc.max_uv_index = acc.max_uv_index === null ? v : Math.max(acc.max_uv_index, v);
  }

  if (reading.illuminance !== null) {
    acc.illuminance_sum += reading.illuminance;
    acc.illuminance_n += 1;
  }
}

function makeRecordCompositeKey(periodType, periodKey, metric, statType) {
  return `${periodType}|${periodKey}|${metric}|${statType}`;
}

function computeRecordsFromReadings(sortedWeatherRows, resolveDayInfo) {
  /** @type {Map<string, { period_type: string; period_key: string; metric: string; stat_type: string; value: number; recorded_at: number; updated_at: number }>} */
  const recordsMap = new Map();

  for (const row of sortedWeatherRows) {
    const { periodKeys } = resolveDayInfo(row.ts);

    for (const metric of MAX_RECORD_METRICS) {
      const value = row[metric];
      if (value === null) continue;
      for (const periodType of PERIOD_TYPES) {
        const periodKey = periodKeys[periodType];
        const key = makeRecordCompositeKey(periodType, periodKey, metric, "max");
        const existing = recordsMap.get(key);
        if (!existing) {
          recordsMap.set(key, {
            period_type: periodType,
            period_key: periodKey,
            metric,
            stat_type: "max",
            value,
            recorded_at: row.ts,
            updated_at: row.ts,
          });
        } else if (value > existing.value) {
          existing.value = value;
          existing.recorded_at = row.ts;
          existing.updated_at = row.ts;
        }
      }
    }

    for (const metric of MIN_RECORD_METRICS) {
      const value = row[metric];
      if (value === null) continue;
      for (const periodType of PERIOD_TYPES) {
        const periodKey = periodKeys[periodType];
        const key = makeRecordCompositeKey(periodType, periodKey, metric, "min");
        const existing = recordsMap.get(key);
        if (!existing) {
          recordsMap.set(key, {
            period_type: periodType,
            period_key: periodKey,
            metric,
            stat_type: "min",
            value,
            recorded_at: row.ts,
            updated_at: row.ts,
          });
        } else if (value < existing.value) {
          existing.value = value;
          existing.recorded_at = row.ts;
          existing.updated_at = row.ts;
        }
      }
    }

    for (const metric of SUM_RECORD_METRICS) {
      const value = row[metric];
      if (value === null) continue;
      for (const periodType of PERIOD_TYPES) {
        const periodKey = periodKeys[periodType];
        const key = makeRecordCompositeKey(periodType, periodKey, metric, "sum");
        const existing = recordsMap.get(key);
        if (!existing) {
          recordsMap.set(key, {
            period_type: periodType,
            period_key: periodKey,
            metric,
            stat_type: "sum",
            value,
            recorded_at: row.ts,
            updated_at: row.ts,
          });
        } else if (value > 0) {
          existing.value += value;
          existing.recorded_at = row.ts;
          existing.updated_at = row.ts;
        }
      }
    }
  }

  return recordsMap;
}

function escapeSqlString(str) {
  const clean = str.replace(/\0/g, "");
  if (!/[\r\n]/.test(clean)) {
    return `'${clean.replace(/'/g, "''")}'`;
  }

  // Keep every SQL statement strictly single-line by encoding CR/LF via SQLite char()
  const parts = [];
  let buffer = "";
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "\n" || ch === "\r") {
      if (buffer.length > 0) {
        parts.push(`'${buffer.replace(/'/g, "''")}'`);
        buffer = "";
      }
      parts.push(ch === "\n" ? "char(10)" : "char(13)");
    } else {
      buffer += ch;
    }
  }
  if (buffer.length > 0) {
    parts.push(`'${buffer.replace(/'/g, "''")}'`);
  }
  return parts.length > 0 ? parts.join(" || ") : "''";
}

function formatSqlLiteral(val) {
  if (val === null || val === undefined) {
    return "NULL";
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) {
      throw new Error(`Cannot serialize non-finite number to SQL: ${String(val)}`);
    }
    return Object.is(val, -0) ? "0" : String(val);
  }
  if (typeof val === "string") {
    return escapeSqlString(val);
  }
  if (typeof val === "boolean") {
    return val ? "1" : "0";
  }
  throw new Error(`Unsupported SQL literal type: ${typeof val}`);
}

function buildTableStatements(tableName, columns, rows, maxWritesPerBatch, upsertTailSql = "") {
  if (rows.length === 0) {
    return [];
  }

  const writeMultiplier = WRITE_MULTIPLIERS[tableName] ?? 1;
  const maxByValues = Math.max(1, Math.floor(MAX_VALUES_PER_STATEMENT / columns.length));
  const maxByBatchBudget = Math.max(1, Math.floor((maxWritesPerBatch - 1) / writeMultiplier));
  const chunkSize = Math.max(
    1,
    Math.min(MAX_ROWS_PER_INSERT, maxByValues, maxByBatchBudget),
  );

  const verb = upsertTailSql ? "INSERT INTO" : "INSERT OR REPLACE INTO";
  const prefix = `${verb} ${tableName} (${columns.join(", ")}) VALUES `;
  const suffix = upsertTailSql ? ` ${upsertTailSql};` : ";";

  const statements = [];

  for (let i = 0; i < rows.length; i += chunkSize) {
    const slice = rows.slice(i, i + chunkSize);
    const tuples = slice.map((row) => {
      const literals = columns.map((col) => formatSqlLiteral(row[col]));
      return `(${literals.join(", ")})`;
    });

    statements.push({
      table: tableName,
      sql: `${prefix}${tuples.join(", ")}${suffix}`,
      rowCount: slice.length,
      estimatedWrites: slice.length * writeMultiplier,
    });
  }

  return statements;
}

/**
 * Convert in-memory PostgreSQL table exports into D1 SQL batch objects.
 *
 * @param {object} input
 * @param {Array<Record<string, unknown>>} [input.weatherData]
 * @param {Array<Record<string, unknown>>} [input.weatherRecords]
 * @param {Array<Record<string, unknown>>} [input.telegramUsers]
 * @param {Array<Record<string, unknown>>} [input.telegramAlerts]
 * @param {Array<Record<string, unknown>>} [input.telegramSchedules]
 * @param {object} [options]
 * @param {string} [options.tzName="Europe/Madrid"]
 * @param {number} [options.maxWritesPerBatch=85000]
 * @param {boolean} [options.backfillRecords=true]
 */
export function convertPostgresExportToD1Batches(input = {}, options = {}) {
  const tzName = options.tzName ?? DEFAULT_TIMEZONE;
  const maxWritesPerBatch = options.maxWritesPerBatch ?? DEFAULT_MAX_WRITES_PER_BATCH;
  const backfillRecords = options.backfillRecords ?? true;

  const minAllowedBudget = Math.max(...Object.values(WRITE_MULTIPLIERS)) + 1;
  if (!Number.isInteger(maxWritesPerBatch) || maxWritesPerBatch < minAllowedBudget) {
    throw new Error(
      `maxWritesPerBatch must be an integer >= ${minAllowedBudget} (got ${String(maxWritesPerBatch)})`,
    );
  }

  // Validate timezone upfront
  getFormatter(tzName);

  // 1. Normalize & deduplicate `telegram_users`
  const usersById = new Map();
  for (const raw of input.telegramUsers ?? []) {
    const createdAt = parsePostgresTimestampMs(raw.created_at, "telegram_users.created_at");
    const updatedAt = isNullishOrEmpty(raw.updated_at)
      ? createdAt
      : parsePostgresTimestampMs(raw.updated_at, "telegram_users.updated_at");
    const userRow = {
      chat_id: parseRequiredInt(raw.chat_id, "telegram_users.chat_id"),
      username: parseNullableText(raw.username),
      first_name: parseNullableText(raw.first_name),
      is_active: parsePostgresBoolean(raw.is_active, 1),
      chat_state: parseNullableText(raw.chat_state),
      chat_state_data: normalizeJsonText(raw.chat_state_data, "telegram_users.chat_state_data"),
      state_updated_at: parseNullableTimestampMs(
        raw.state_updated_at,
        "telegram_users.state_updated_at",
      ),
      created_at: createdAt,
      updated_at: updatedAt,
    };
    usersById.set(userRow.chat_id, userRow);
  }
  const telegramUsersRows = Array.from(usersById.values()).sort(
    (a, b) => a.chat_id - b.chat_id,
  );

  // 2. Normalize `telegram_alerts`
  const alertsById = new Map();
  for (const raw of input.telegramAlerts ?? []) {
    const metric = parseRequiredText(raw.metric, "telegram_alerts.metric");
    if (!VALID_ALERT_METRICS.has(metric)) {
      throw new Error(`Invalid telegram_alerts.metric: "${metric}"`);
    }
    const operator = parseRequiredText(raw.operator, "telegram_alerts.operator");
    if (!VALID_ALERT_OPERATORS.has(operator)) {
      throw new Error(`Invalid telegram_alerts.operator: "${operator}"`);
    }
    const cooldown = isNullishOrEmpty(raw.cooldown_minutes)
      ? 60
      : parseRequiredInt(raw.cooldown_minutes, "telegram_alerts.cooldown_minutes");
    if (cooldown < 1 || cooldown > 1440) {
      throw new Error(`Out-of-range telegram_alerts.cooldown_minutes: ${cooldown}`);
    }
    const createdAt = parsePostgresTimestampMs(raw.created_at, "telegram_alerts.created_at");
    const updatedAt = isNullishOrEmpty(raw.updated_at)
      ? createdAt
      : parsePostgresTimestampMs(raw.updated_at, "telegram_alerts.updated_at");

    const alertRow = {
      id: parseRequiredInt(raw.id, "telegram_alerts.id"),
      chat_id: parseRequiredInt(raw.chat_id, "telegram_alerts.chat_id"),
      metric,
      operator,
      threshold: parseRequiredFloat(raw.threshold, "telegram_alerts.threshold"),
      enabled: parsePostgresBoolean(raw.enabled, 1),
      is_triggered: parsePostgresBoolean(raw.is_triggered, 0),
      cooldown_minutes: cooldown,
      last_triggered_at: parseNullableTimestampMs(
        raw.last_triggered_at,
        "telegram_alerts.last_triggered_at",
      ),
      created_at: createdAt,
      updated_at: updatedAt,
    };
    alertsById.set(alertRow.id, alertRow);
  }
  const telegramAlertsRows = Array.from(alertsById.values()).sort((a, b) => a.id - b.id);

  // 3. Normalize `telegram_schedules`
  const schedulesById = new Map();
  for (const raw of input.telegramSchedules ?? []) {
    const daysMode = isNullishOrEmpty(raw.days_mode)
      ? "daily"
      : parseRequiredText(raw.days_mode, "telegram_schedules.days_mode");
    if (!VALID_SCHEDULE_MODES.has(daysMode)) {
      throw new Error(`Invalid telegram_schedules.days_mode: "${daysMode}"`);
    }
    const createdAt = parsePostgresTimestampMs(
      raw.created_at,
      "telegram_schedules.created_at",
    );
    const updatedAt = isNullishOrEmpty(raw.updated_at)
      ? createdAt
      : parsePostgresTimestampMs(raw.updated_at, "telegram_schedules.updated_at");

    const scheduleRow = {
      id: parseRequiredInt(raw.id, "telegram_schedules.id"),
      chat_id: parseRequiredInt(raw.chat_id, "telegram_schedules.chat_id"),
      notify_time: normalizeNotifyTime(raw.notify_time),
      days_mode: daysMode,
      enabled: parsePostgresBoolean(raw.enabled, 1),
      last_sent_date: normalizeDateString(raw.last_sent_date),
      created_at: createdAt,
      updated_at: updatedAt,
    };
    schedulesById.set(scheduleRow.id, scheduleRow);
  }
  const telegramSchedulesRows = Array.from(schedulesById.values()).sort(
    (a, b) => a.id - b.id,
  );

  // 4. Normalize, deduplicate, and sort `weather_data`
  const weatherByTs = new Map();
  for (const raw of input.weatherData ?? []) {
    const rawTime = raw.time !== undefined ? raw.time : raw.ts;
    const ts = parsePostgresTimestampMs(rawTime, "weather_data.time");
    weatherByTs.set(ts, {
      ts,
      temperature: parseNullableFloat(raw.temperature, "weather_data.temperature"),
      humidity: parseNullableFloat(raw.humidity, "weather_data.humidity"),
      pressure: parseNullableFloat(raw.pressure, "weather_data.pressure"),
      wind_speed: parseNullableFloat(raw.wind_speed, "weather_data.wind_speed"),
      wind_direction: parseNullableFloat(raw.wind_direction, "weather_data.wind_direction"),
      wind_gust: parseNullableFloat(raw.wind_gust, "weather_data.wind_gust"),
      rain: parseNullableFloat(raw.rain, "weather_data.rain"),
      uv_index: parseNullableFloat(raw.uv_index, "weather_data.uv_index"),
      illuminance: parseNullableFloat(raw.illuminance, "weather_data.illuminance"),
    });
  }
  const weatherDataRows = Array.from(weatherByTs.values()).sort((a, b) => a.ts - b.ts);

  // 5. Recompute `hourly_weather_stats` (UTC) and `daily_weather_stats` (local midnight in `tzName`)
  const resolveDayInfo = createLocalDayResolver(tzName);
  const hourlyMap = new Map();
  const dailyMap = new Map();

  for (const row of weatherDataRows) {
    const hourBucket = getUtcHourBucketMs(row.ts);
    let hourAcc = hourlyMap.get(hourBucket);
    if (!hourAcc) {
      hourAcc = createEmptyStatsBucket(hourBucket);
      hourlyMap.set(hourBucket, hourAcc);
    }
    accumulateReadingIntoBucket(hourAcc, row);

    const { dayStartUtcMs } = resolveDayInfo(row.ts);
    let dayAcc = dailyMap.get(dayStartUtcMs);
    if (!dayAcc) {
      dayAcc = createEmptyStatsBucket(dayStartUtcMs);
      dailyMap.set(dayStartUtcMs, dayAcc);
    }
    accumulateReadingIntoBucket(dayAcc, row);
  }

  const hourlyStatsRows = Array.from(hourlyMap.values()).sort(
    (a, b) => a.bucket - b.bucket,
  );
  const dailyStatsRows = Array.from(dailyMap.values()).sort(
    (a, b) => a.bucket - b.bucket,
  );

  // 6. Import `weather_records` and/or backfill & merge from `weather_data`
  const recordsMap = new Map();
  const importedRecordKeys = new Set();

  for (const raw of input.weatherRecords ?? []) {
    const periodType = parseRequiredText(raw.period_type, "weather_records.period_type");
    if (!VALID_PERIOD_SET.has(periodType)) {
      throw new Error(`Invalid weather_records.period_type: "${periodType}"`);
    }
    const statType = parseRequiredText(raw.stat_type, "weather_records.stat_type");
    if (!VALID_STAT_SET.has(statType)) {
      throw new Error(`Invalid weather_records.stat_type: "${statType}"`);
    }
    const periodKey = parseRequiredText(raw.period_key, "weather_records.period_key");
    const metric = parseRequiredText(raw.metric, "weather_records.metric");
    const value = parseRequiredFloat(raw.value, "weather_records.value");
    const recordedAt = parsePostgresTimestampMs(
      raw.recorded_at,
      "weather_records.recorded_at",
    );
    const updatedAt = isNullishOrEmpty(raw.updated_at)
      ? recordedAt
      : parsePostgresTimestampMs(raw.updated_at, "weather_records.updated_at");

    const key = makeRecordCompositeKey(periodType, periodKey, metric, statType);
    importedRecordKeys.add(key);
    recordsMap.set(key, {
      period_type: periodType,
      period_key: periodKey,
      metric,
      stat_type: statType,
      value,
      recorded_at: recordedAt,
      updated_at: updatedAt,
    });
  }

  if (backfillRecords && weatherDataRows.length > 0) {
    const computedMap = computeRecordsFromReadings(weatherDataRows, resolveDayInfo);
    for (const [key, backfilled] of computedMap.entries()) {
      const existing = recordsMap.get(key);
      if (!existing) {
        recordsMap.set(key, backfilled);
        continue;
      }
      // If `weather_records` was exported from Postgres, avoid double-counting `rain` sums
      // while still merging `max` / `min` extrema safely.
      if (backfilled.stat_type === "max" && backfilled.value > existing.value) {
        existing.value = backfilled.value;
        existing.recorded_at = backfilled.recorded_at;
        existing.updated_at = Math.max(existing.updated_at, backfilled.updated_at);
      } else if (backfilled.stat_type === "min" && backfilled.value < existing.value) {
        existing.value = backfilled.value;
        existing.recorded_at = backfilled.recorded_at;
        existing.updated_at = Math.max(existing.updated_at, backfilled.updated_at);
      }
    }
  }

  const weatherRecordsRows = Array.from(recordsMap.values()).sort((a, b) => {
    if (a.period_type !== b.period_type) return a.period_type.localeCompare(b.period_type);
    if (a.period_key !== b.period_key) return a.period_key.localeCompare(b.period_key);
    if (a.metric !== b.metric) return a.metric.localeCompare(b.metric);
    return a.stat_type.localeCompare(b.stat_type);
  });

  // 7. Build chunked idempotent SQL statements in foreign-key-safe order.
  // Use `ON CONFLICT(chat_id) DO UPDATE` on `telegram_users` so re-running batches never
  // triggers `ON DELETE CASCADE` on child `telegram_alerts` / `telegram_schedules`,
  // and `INSERT OR REPLACE INTO` on all remaining tables.
  const usersConflictSql =
    "ON CONFLICT(chat_id) DO UPDATE SET " +
    "username = excluded.username, " +
    "first_name = excluded.first_name, " +
    "is_active = excluded.is_active, " +
    "chat_state = excluded.chat_state, " +
    "chat_state_data = excluded.chat_state_data, " +
    "state_updated_at = excluded.state_updated_at, " +
    "created_at = excluded.created_at, " +
    "updated_at = excluded.updated_at";

  const allStatements = [
    ...buildTableStatements(
      "telegram_users",
      TELEGRAM_USERS_COLUMNS,
      telegramUsersRows,
      maxWritesPerBatch,
      usersConflictSql,
    ),
    ...buildTableStatements(
      "telegram_alerts",
      TELEGRAM_ALERTS_COLUMNS,
      telegramAlertsRows,
      maxWritesPerBatch,
    ),
    ...buildTableStatements(
      "telegram_schedules",
      TELEGRAM_SCHEDULES_COLUMNS,
      telegramSchedulesRows,
      maxWritesPerBatch,
    ),
    ...buildTableStatements(
      "weather_data",
      WEATHER_DATA_COLUMNS,
      weatherDataRows,
      maxWritesPerBatch,
    ),
    ...buildTableStatements(
      "hourly_weather_stats",
      AGGREGATE_STATS_COLUMNS,
      hourlyStatsRows,
      maxWritesPerBatch,
    ),
    ...buildTableStatements(
      "daily_weather_stats",
      AGGREGATE_STATS_COLUMNS,
      dailyStatsRows,
      maxWritesPerBatch,
    ),
    ...buildTableStatements(
      "weather_records",
      WEATHER_RECORDS_COLUMNS,
      weatherRecordsRows,
      maxWritesPerBatch,
    ),
  ];

  // 8. Partition statements into daily batch files strictly below `maxWritesPerBatch`
  const rawBatches = [];
  let currentStatements = [];
  let currentRows = 0;
  let currentWrites = 0;

  for (const stmt of allStatements) {
    if (
      currentStatements.length > 0 &&
      currentWrites + stmt.estimatedWrites >= maxWritesPerBatch
    ) {
      rawBatches.push({
        statements: currentStatements,
        rowCount: currentRows,
        estimatedWrites: currentWrites,
      });
      currentStatements = [];
      currentRows = 0;
      currentWrites = 0;
    }

    currentStatements.push(stmt.sql);
    currentRows += stmt.rowCount;
    currentWrites += stmt.estimatedWrites;
  }

  if (currentStatements.length > 0) {
    rawBatches.push({
      statements: currentStatements,
      rowCount: currentRows,
      estimatedWrites: currentWrites,
    });
  }

  const padWidth = Math.max(2, String(rawBatches.length).length);
  const batches = rawBatches.map((b, idx) => ({
    fileName: `batch_${String(idx + 1).padStart(padWidth, "0")}.sql`,
    sql: `${b.statements.join("\n")}\n`,
    statementCount: b.statements.length,
    rowCount: b.rowCount,
    estimatedWrites: b.estimatedWrites,
  }));

  const totalEstimatedWrites = batches.reduce((acc, b) => acc + b.estimatedWrites, 0);

  return {
    batches,
    counts: {
      telegram_users: telegramUsersRows.length,
      telegram_alerts: telegramAlertsRows.length,
      telegram_schedules: telegramSchedulesRows.length,
      weather_data: weatherDataRows.length,
      hourly_weather_stats: hourlyStatsRows.length,
      daily_weather_stats: dailyStatsRows.length,
      weather_records: weatherRecordsRows.length,
    },
    totalEstimatedWrites,
  };
}

async function loadNodeModule(specifier) {
  return import(/* @vite-ignore */ specifier);
}

async function readOptionalExportTable(fsMod, pathMod, inputDir, baseName) {
  const jsonPath = pathMod.join(inputDir, `${baseName}.json`);
  const csvPath = pathMod.join(inputDir, `${baseName}.csv`);

  try {
    const rawJson = await fsMod.readFile(jsonPath, "utf8");
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) {
      throw new Error(`Expected JSON array in ${jsonPath}`);
    }
    return parsed;
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }

  try {
    const rawCsv = await fsMod.readFile(csvPath, "utf8");
    return parseCsv(rawCsv);
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }

  return undefined;
}

/**
 * Node.js directory driver: reads `.json`/`.csv` tables from `inputDir` and writes
 * `batch_01.sql`, `batch_02.sql`, ... into `outputDir`.
 */
export async function migrateDirectory({
  inputDir,
  outputDir,
  tzName = DEFAULT_TIMEZONE,
  maxWritesPerBatch = DEFAULT_MAX_WRITES_PER_BATCH,
}) {
  if (!inputDir || !outputDir) {
    throw new Error("Both --input-dir and --output-dir are required");
  }

  const fsMod = await loadNodeModule("node:fs/promises");
  const pathMod = await loadNodeModule("node:path");

  const [
    weatherData,
    weatherRecords,
    telegramUsers,
    telegramAlerts,
    telegramSchedules,
  ] = await Promise.all([
    readOptionalExportTable(fsMod, pathMod, inputDir, "weather_data"),
    readOptionalExportTable(fsMod, pathMod, inputDir, "weather_records"),
    readOptionalExportTable(fsMod, pathMod, inputDir, "telegram_users"),
    readOptionalExportTable(fsMod, pathMod, inputDir, "telegram_alerts"),
    readOptionalExportTable(fsMod, pathMod, inputDir, "telegram_schedules"),
  ]);

  if (
    weatherData === undefined &&
    weatherRecords === undefined &&
    telegramUsers === undefined &&
    telegramAlerts === undefined &&
    telegramSchedules === undefined
  ) {
    throw new Error(
      `No supported export files (*.json or *.csv) found in "${inputDir}"`,
    );
  }

  const result = convertPostgresExportToD1Batches(
    {
      weatherData,
      weatherRecords,
      telegramUsers,
      telegramAlerts,
      telegramSchedules,
    },
    { tzName, maxWritesPerBatch },
  );

  await fsMod.mkdir(outputDir, { recursive: true });
  const existingEntries = await fsMod.readdir(outputDir);
  for (const entry of existingEntries) {
    if (/^batch_\d+\.sql$/.test(entry)) {
      await fsMod.unlink(pathMod.join(outputDir, entry));
    }
  }

  for (const batch of result.batches) {
    await fsMod.writeFile(pathMod.join(outputDir, batch.fileName), batch.sql, "utf8");
  }

  return result;
}

function parseCliArgs(argv) {
  const opts = {
    inputDir: "",
    outputDir: "",
    tzName: DEFAULT_TIMEZONE,
    maxWritesPerBatch: DEFAULT_MAX_WRITES_PER_BATCH,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--input-dir" && i + 1 < argv.length) {
      opts.inputDir = argv[++i];
    } else if (arg === "--output-dir" && i + 1 < argv.length) {
      opts.outputDir = argv[++i];
    } else if (arg === "--tz" && i + 1 < argv.length) {
      opts.tzName = argv[++i];
    } else if (arg === "--max-writes-per-batch" && i + 1 < argv.length) {
      opts.maxWritesPerBatch = Number(argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete CLI argument: "${arg}"`);
    }
  }

  return opts;
}

async function runCli(argv) {
  const proc = globalThis.process;
  try {
    const opts = parseCliArgs(argv);
    if (opts.help || !opts.inputDir || !opts.outputDir) {
      console.log(
        "Usage: node scripts/migrate-postgres-to-d1.mjs --input-dir <dir> --output-dir <dir> [--tz Europe/Madrid] [--max-writes-per-batch 85000]",
      );
      if (!opts.help) {
        proc.exitCode = 1;
      }
      return;
    }

    const result = await migrateDirectory(opts);
    console.log(
      JSON.stringify(
        {
          counts: result.counts,
          totalEstimatedWrites: result.totalEstimatedWrites,
          batches: result.batches.map((b) => ({
            fileName: b.fileName,
            statementCount: b.statementCount,
            rowCount: b.rowCount,
            estimatedWrites: b.estimatedWrites,
          })),
        },
        null,
        2,
      ),
    );
  } catch (err) {
    console.error(
      `Migration failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    if (proc) {
      proc.exitCode = 1;
    }
  }
}

const nodeProcess = globalThis.process;
if (
  nodeProcess &&
  nodeProcess.versions &&
  nodeProcess.versions.node &&
  Array.isArray(nodeProcess.argv) &&
  nodeProcess.argv[1]
) {
  loadNodeModule("node:url").then(async ({ fileURLToPath }) => {
    const { resolve } = await loadNodeModule("node:path");
    if (resolve(fileURLToPath(import.meta.url)) === resolve(nodeProcess.argv[1])) {
      await runCli(nodeProcess.argv.slice(2));
    }
  });
}
