/**
 * Shared weather query domain service for public REST endpoints and Telegram bot handlers.
 * Mirrors `weather-api/app/services/weather_queries.py` and `weather-api/app/routers/weather.py`.
 */

import type {
  HistoryRange,
  StatsPeriod,
} from "../schemas";
import {
  COMPARE_HISTORY_RANGES,
  PERIOD_TYPES,
  type CompareHistoryRange,
  type PeriodType,
  type TodaySummaryPayload,
  type WeatherHistoryComparePayload,
  type WeatherPeriodRecordsPayload,
  type WeatherRecordsSummaryPayload,
  type WeatherResponsePayload,
  type WeatherStatsResponsePayload,
} from "../types";
import {
  computePeriodKeys,
  DEFAULT_TIMEZONE,
  getUtcHourBucketMs,
  toIsoTimestamp,
} from "../utils/time";
import { rowsToRecordDict } from "./records";

export const CARDINAL_DIRECTIONS: ReadonlyArray<readonly [string, string]> = [
  ["N", "norte"],
  ["NE", "noreste"],
  ["E", "este"],
  ["SE", "sureste"],
  ["S", "sur"],
  ["SO", "suroeste"],
  ["O", "oeste"],
  ["NO", "noroeste"],
] as const;

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

const HISTORY_RANGE_DURATION_MS: Record<HistoryRange, number> = {
  "1h": 1 * MS_PER_HOUR,
  "6h": 6 * MS_PER_HOUR,
  "12h": 12 * MS_PER_HOUR,
  "24h": 24 * MS_PER_HOUR,
  "7d": 7 * MS_PER_DAY,
  "30d": 30 * MS_PER_DAY,
};

const COMPARE_OFFSET_HOURS: Record<CompareHistoryRange, number> = {
  "1h": 24,
  "6h": 24,
  "12h": 24,
  "24h": 24,
  "7d": 7 * 24,
  "30d": 30 * 24,
};

interface RawWeatherRow {
  ts: number;
  temperature: number | null;
  humidity: number | null;
  pressure: number | null;
  wind_speed: number | null;
  wind_direction: number | null;
  wind_gust: number | null;
  rain: number | null;
  uv_index: number | null;
  illuminance: number | null;
}

interface RawStatsRow {
  bucket: number;
  avg_temp: number | null;
  min_temp: number | null;
  max_temp: number | null;
  avg_humidity: number | null;
  min_humidity: number | null;
  max_humidity: number | null;
  avg_pressure: number | null;
  avg_wind_speed: number | null;
  max_wind_speed: number | null;
  max_wind_gust: number | null;
  total_rain: number | null;
  max_uv_index: number | null;
  avg_illuminance: number | null;
  sample_count: number;
}

interface RawRecordRow {
  period_type?: string;
  metric: string;
  stat_type: string;
  value: number;
  recorded_at: number;
}

interface RawPeriodKeyRow {
  period_key: string;
}

function toNullableNumber(value: number | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function mapWeatherRow(row: RawWeatherRow): WeatherResponsePayload {
  return {
    time: toIsoTimestamp(Number(row.ts)),
    temperature: toNullableNumber(row.temperature),
    humidity: toNullableNumber(row.humidity),
    pressure: toNullableNumber(row.pressure),
    wind_speed: toNullableNumber(row.wind_speed),
    wind_direction: toNullableNumber(row.wind_direction),
    wind_gust: toNullableNumber(row.wind_gust),
    rain: toNullableNumber(row.rain),
    uv_index: toNullableNumber(row.uv_index),
    illuminance: toNullableNumber(row.illuminance),
  };
}

function mapStatsRow(row: RawStatsRow): WeatherStatsResponsePayload {
  return {
    bucket: toIsoTimestamp(Number(row.bucket)),
    avg_temp: toNullableNumber(row.avg_temp),
    min_temp: toNullableNumber(row.min_temp),
    max_temp: toNullableNumber(row.max_temp),
    avg_humidity: toNullableNumber(row.avg_humidity),
    min_humidity: toNullableNumber(row.min_humidity),
    max_humidity: toNullableNumber(row.max_humidity),
    avg_pressure: toNullableNumber(row.avg_pressure),
    avg_wind_speed: toNullableNumber(row.avg_wind_speed),
    max_wind_speed: toNullableNumber(row.max_wind_speed),
    max_wind_gust: toNullableNumber(row.max_wind_gust),
    total_rain: toNullableNumber(row.total_rain),
    max_uv_index: toNullableNumber(row.max_uv_index),
    avg_illuminance: toNullableNumber(row.avg_illuminance),
    sample_count: Number(row.sample_count ?? 0),
  };
}

/**
 * Convert wind azimuth in degrees to one of 8 Spanish compass sectors (`N`, `NE`, ..., `NO`).
 * Handles negative angles, values `>= 360`, and `null`/`undefined`/`NaN`/`Infinity` -> `"N/D"`.
 */
export function degreesToCardinal(
  degrees: number | null | undefined,
  fullName: boolean = false,
): string {
  if (
    degrees === null ||
    degrees === undefined ||
    typeof degrees !== "number" ||
    !Number.isFinite(degrees)
  ) {
    return "N/D";
  }

  const normalized = ((degrees % 360) + 360) % 360;
  const sectorIndex =
    Math.floor((normalized + 22.5) / 45) % CARDINAL_DIRECTIONS.length;
  return CARDINAL_DIRECTIONS[sectorIndex][fullName ? 1 : 0];
}

/**
 * Fetch the most recent weather reading from `weather_data`, or `null` if empty.
 */
export async function fetchCurrentWeather(
  db: D1Database,
): Promise<WeatherResponsePayload | null> {
  const row = await db
    .prepare(
      `
      SELECT ts, temperature, humidity, pressure,
             wind_speed, wind_direction, wind_gust,
             rain, uv_index, illuminance
      FROM weather_data
      ORDER BY ts DESC
      LIMIT 1
    `,
    )
    .first<RawWeatherRow>();

  return row ? mapWeatherRow(row) : null;
}

/**
 * Fetch historical records and up to 60 available period keys for a single `period`
 * in one atomic `db.batch([...])` call.
 */
export async function fetchPeriodRecords(
  db: D1Database,
  period: PeriodType,
  tzName: string = DEFAULT_TIMEZONE,
  key?: string | null,
  nowMs?: number,
): Promise<WeatherPeriodRecordsPayload> {
  if (!(PERIOD_TYPES as readonly string[]).includes(period)) {
    throw new Error(`Unsupported period type: ${JSON.stringify(period)}`);
  }

  const targetKey =
    key && key.length > 0
      ? key
      : computePeriodKeys(nowMs ?? Date.now(), tzName)[period];

  const stmtRecords = db
    .prepare(
      `
      SELECT metric, stat_type, value, recorded_at
      FROM weather_records
      WHERE period_type = ?1 AND period_key = ?2
    `,
    )
    .bind(period, targetKey);

  const stmtKeys = db
    .prepare(
      `
      SELECT DISTINCT period_key
      FROM weather_records
      WHERE period_type = ?1
      ORDER BY period_key DESC
      LIMIT 60
    `,
    )
    .bind(period);

  const [recordsRes, keysRes] = await db.batch([stmtRecords, stmtKeys]);
  const recordRows = (recordsRes.results ?? []) as RawRecordRow[];
  const keyRows = (keysRes.results ?? []) as RawPeriodKeyRow[];

  return {
    period_type: period,
    period_key: targetKey,
    records: rowsToRecordDict(recordRows),
    available_keys: keyRows.map((r) => String(r.period_key)),
  };
}

/**
 * Fetch current records across all 5 horizons (`daily`, `weekly`, `monthly`, `yearly`, `all_time`)
 * plus up to 60 `available_keys` per horizon in a single `db.batch([...])` without full-table scans.
 */
export async function fetchRecordsSummary(
  db: D1Database,
  tzName: string = DEFAULT_TIMEZONE,
  nowMs?: number,
): Promise<WeatherRecordsSummaryPayload> {
  const periodKeys = computePeriodKeys(nowMs ?? Date.now(), tzName);

  const stmtActiveRecords = db
    .prepare(
      `
      SELECT period_type, metric, stat_type, value, recorded_at
      FROM weather_records
      WHERE (period_type = 'daily' AND period_key = ?1)
         OR (period_type = 'weekly' AND period_key = ?2)
         OR (period_type = 'monthly' AND period_key = ?3)
         OR (period_type = 'yearly' AND period_key = ?4)
         OR (period_type = 'all_time' AND period_key = ?5)
    `,
    )
    .bind(
      periodKeys.daily,
      periodKeys.weekly,
      periodKeys.monthly,
      periodKeys.yearly,
      periodKeys.all_time,
    );

  const keyStatements = PERIOD_TYPES.map((periodType) =>
    db
      .prepare(
        `
        SELECT DISTINCT period_key
        FROM weather_records
        WHERE period_type = ?1
        ORDER BY period_key DESC
        LIMIT 60
      `,
      )
      .bind(periodType),
  );

  const batchResults = await db.batch([stmtActiveRecords, ...keyStatements]);
  const activeRows = (batchResults[0].results ?? []) as RawRecordRow[];

  const groupedRows: Record<PeriodType, RawRecordRow[]> = {
    daily: [],
    weekly: [],
    monthly: [],
    yearly: [],
    all_time: [],
  };

  for (const row of activeRows) {
    const pt = row.period_type as PeriodType | undefined;
    if (pt && pt in groupedRows) {
      groupedRows[pt].push(row);
    }
  }

  const buildPeriodPayload = (
    periodType: PeriodType,
    index: number,
  ): WeatherPeriodRecordsPayload => {
    const keyRows = (batchResults[index + 1].results ?? []) as RawPeriodKeyRow[];
    return {
      period_type: periodType,
      period_key: periodKeys[periodType],
      records: rowsToRecordDict(groupedRows[periodType]),
      available_keys: keyRows.map((r) => String(r.period_key)),
    };
  };

  return {
    timezone: tzName,
    daily: buildPeriodPayload("daily", 0),
    weekly: buildPeriodPayload("weekly", 1),
    monthly: buildPeriodPayload("monthly", 2),
    yearly: buildPeriodPayload("yearly", 3),
    all_time: buildPeriodPayload("all_time", 4),
  };
}

/**
 * Fetch the latest weather reading together with today's `daily` records in `tzName`.
 */
export async function fetchTodaySummary(
  db: D1Database,
  tzName: string = DEFAULT_TIMEZONE,
  nowMs?: number,
): Promise<TodaySummaryPayload> {
  const dailyKey = computePeriodKeys(nowMs ?? Date.now(), tzName).daily;

  const stmtCurrent = db.prepare(
    `
    SELECT ts, temperature, humidity, pressure,
           wind_speed, wind_direction, wind_gust,
           rain, uv_index, illuminance
    FROM weather_data
    ORDER BY ts DESC
    LIMIT 1
  `,
  );

  const stmtRecords = db
    .prepare(
      `
      SELECT metric, stat_type, value, recorded_at
      FROM weather_records
      WHERE period_type = 'daily' AND period_key = ?1
    `,
    )
    .bind(dailyKey);

  const stmtKeys = db.prepare(
    `
    SELECT DISTINCT period_key
    FROM weather_records
    WHERE period_type = 'daily'
    ORDER BY period_key DESC
    LIMIT 60
  `,
  );

  const [currentRes, recordsRes, keysRes] = await db.batch([
    stmtCurrent,
    stmtRecords,
    stmtKeys,
  ]);

  const currentRows = (currentRes.results ?? []) as RawWeatherRow[];
  const recordRows = (recordsRes.results ?? []) as RawRecordRow[];
  const keyRows = (keysRes.results ?? []) as RawPeriodKeyRow[];

  return {
    current: currentRows.length > 0 ? mapWeatherRow(currentRows[0]) : null,
    daily: {
      period_type: "daily",
      period_key: dailyKey,
      records: rowsToRecordDict(recordRows),
      available_keys: keyRows.map((r) => String(r.period_key)),
    },
  };
}

/**
 * Fetch historical weather series for `1h`, `6h`, `12h`, `24h`, `7d`, or `30d`.
 * - `1h`..`24h`: raw rows from `weather_data`
 * - `7d`: 15-minute buckets (`900_000 ms`) from `weather_data`
 * - `30d`: pre-aggregated hourly rows from `hourly_weather_stats` (preserving `wind_direction`)
 */
export async function fetchWeatherHistory(
  db: D1Database,
  range: HistoryRange,
  nowMs?: number,
): Promise<WeatherResponsePayload[]> {
  const durationMs = HISTORY_RANGE_DURATION_MS[range];
  if (!durationMs) {
    throw new Error(`Unsupported history range: ${JSON.stringify(range)}`);
  }

  const currentMs = nowMs ?? Date.now();
  const sinceMs = currentMs - durationMs;

  if (range === "30d") {
    const sinceBucketMs = getUtcHourBucketMs(sinceMs);
    const res = await db
      .prepare(
        `
        SELECT
          bucket AS ts,
          CASE WHEN temp_n > 0 THEN temp_sum / temp_n ELSE NULL END AS temperature,
          CASE WHEN humidity_n > 0 THEN humidity_sum / humidity_n ELSE NULL END AS humidity,
          CASE WHEN pressure_n > 0 THEN pressure_sum / pressure_n ELSE NULL END AS pressure,
          CASE WHEN wind_speed_n > 0 THEN wind_speed_sum / wind_speed_n ELSE NULL END AS wind_speed,
          CASE WHEN wind_dir_n > 0 THEN wind_dir_sum / wind_dir_n ELSE NULL END AS wind_direction,
          max_wind_gust AS wind_gust,
          CASE WHEN rain_n > 0 THEN rain_sum ELSE NULL END AS rain,
          max_uv_index AS uv_index,
          CASE WHEN illuminance_n > 0 THEN illuminance_sum / illuminance_n ELSE NULL END AS illuminance
        FROM hourly_weather_stats
        WHERE bucket >= ?1
        ORDER BY bucket ASC
      `,
      )
      .bind(sinceBucketMs)
      .all<RawWeatherRow>();

    return (res.results ?? []).map(mapWeatherRow);
  }

  if (range === "7d") {
    const res = await db
      .prepare(
        `
        SELECT
          ((ts / 900000) * 900000) AS ts,
          AVG(temperature) AS temperature,
          AVG(humidity) AS humidity,
          AVG(pressure) AS pressure,
          AVG(wind_speed) AS wind_speed,
          AVG(wind_direction) AS wind_direction,
          MAX(wind_gust) AS wind_gust,
          SUM(rain) AS rain,
          MAX(uv_index) AS uv_index,
          AVG(illuminance) AS illuminance
        FROM weather_data
        WHERE ts >= ?1
        GROUP BY 1
        ORDER BY 1 ASC
      `,
      )
      .bind(sinceMs)
      .all<RawWeatherRow>();

    return (res.results ?? []).map(mapWeatherRow);
  }

  const res = await db
    .prepare(
      `
      SELECT ts, temperature, humidity, pressure,
             wind_speed, wind_direction, wind_gust,
             rain, uv_index, illuminance
      FROM weather_data
      WHERE ts >= ?1
      ORDER BY ts ASC
    `,
    )
    .bind(sinceMs)
    .all<RawWeatherRow>();

  return (res.results ?? []).map(mapWeatherRow);
}

/**
 * Fetch a weather history series (`1h`..`30d`) together with the matching previous period
 * (`24h` earlier for intraday ranges, `7d` for `7d`, `30d` for `30d`) in one `db.batch([...])`.
 */
export async function fetchWeatherHistoryCompare(
  db: D1Database,
  range: CompareHistoryRange,
  nowMs?: number,
): Promise<WeatherHistoryComparePayload> {
  if (!(COMPARE_HISTORY_RANGES as readonly string[]).includes(range)) {
    throw new Error(`Unsupported compare history range: ${JSON.stringify(range)}`);
  }

  const durationMs = HISTORY_RANGE_DURATION_MS[range];
  const offsetHours = COMPARE_OFFSET_HOURS[range];
  const offsetMs = offsetHours * MS_PER_HOUR;
  const currentMs = nowMs ?? Date.now();
  const currentSinceMs = currentMs - durationMs;
  const previousEndMs = currentMs - offsetMs;
  const previousSinceMs = previousEndMs - durationMs;

  if (range === "30d") {
    const currentSinceBucketMs = getUtcHourBucketMs(currentSinceMs);
    const previousSinceBucketMs = getUtcHourBucketMs(previousSinceMs);
    const previousEndBucketMs = getUtcHourBucketMs(previousEndMs);

    const hourlySelect = `
      SELECT
        bucket AS ts,
        CASE WHEN temp_n > 0 THEN temp_sum / temp_n ELSE NULL END AS temperature,
        CASE WHEN humidity_n > 0 THEN humidity_sum / humidity_n ELSE NULL END AS humidity,
        CASE WHEN pressure_n > 0 THEN pressure_sum / pressure_n ELSE NULL END AS pressure,
        CASE WHEN wind_speed_n > 0 THEN wind_speed_sum / wind_speed_n ELSE NULL END AS wind_speed,
        CASE WHEN wind_dir_n > 0 THEN wind_dir_sum / wind_dir_n ELSE NULL END AS wind_direction,
        max_wind_gust AS wind_gust,
        CASE WHEN rain_n > 0 THEN rain_sum ELSE NULL END AS rain,
        max_uv_index AS uv_index,
        CASE WHEN illuminance_n > 0 THEN illuminance_sum / illuminance_n ELSE NULL END AS illuminance
      FROM hourly_weather_stats
    `;

    const stmtCurrent = db
      .prepare(`${hourlySelect} WHERE bucket >= ?1 ORDER BY bucket ASC`)
      .bind(currentSinceBucketMs);

    const stmtPrevious = db
      .prepare(
        `${hourlySelect} WHERE bucket >= ?1 AND bucket <= ?2 ORDER BY bucket ASC`,
      )
      .bind(previousSinceBucketMs, previousEndBucketMs);

    const [currentRes, previousRes] = await db.batch([stmtCurrent, stmtPrevious]);
    const currentRows = (currentRes.results ?? []) as RawWeatherRow[];
    const previousRows = (previousRes.results ?? []) as RawWeatherRow[];

    return {
      range,
      offset_hours: offsetHours,
      current: currentRows.map(mapWeatherRow),
      previous: previousRows.map(mapWeatherRow),
    };
  }

  if (range === "7d") {
    const bucketedSelect = `
      SELECT
        ((ts / 900000) * 900000) AS ts,
        AVG(temperature) AS temperature,
        AVG(humidity) AS humidity,
        AVG(pressure) AS pressure,
        AVG(wind_speed) AS wind_speed,
        AVG(wind_direction) AS wind_direction,
        MAX(wind_gust) AS wind_gust,
        SUM(rain) AS rain,
        MAX(uv_index) AS uv_index,
        AVG(illuminance) AS illuminance
      FROM weather_data
    `;

    const stmtCurrent = db
      .prepare(`${bucketedSelect} WHERE ts >= ?1 GROUP BY 1 ORDER BY 1 ASC`)
      .bind(currentSinceMs);

    const stmtPrevious = db
      .prepare(
        `${bucketedSelect} WHERE ts >= ?1 AND ts <= ?2 GROUP BY 1 ORDER BY 1 ASC`,
      )
      .bind(previousSinceMs, previousEndMs);

    const [currentRes, previousRes] = await db.batch([stmtCurrent, stmtPrevious]);
    const currentRows = (currentRes.results ?? []) as RawWeatherRow[];
    const previousRows = (previousRes.results ?? []) as RawWeatherRow[];

    return {
      range,
      offset_hours: offsetHours,
      current: currentRows.map(mapWeatherRow),
      previous: previousRows.map(mapWeatherRow),
    };
  }

  const stmtCurrent = db
    .prepare(
      `
      SELECT ts, temperature, humidity, pressure,
             wind_speed, wind_direction, wind_gust,
             rain, uv_index, illuminance
      FROM weather_data
      WHERE ts >= ?1
      ORDER BY ts ASC
    `,
    )
    .bind(currentSinceMs);

  const stmtPrevious = db
    .prepare(
      `
      SELECT ts, temperature, humidity, pressure,
             wind_speed, wind_direction, wind_gust,
             rain, uv_index, illuminance
      FROM weather_data
      WHERE ts >= ?1 AND ts <= ?2
      ORDER BY ts ASC
    `,
    )
    .bind(previousSinceMs, previousEndMs);

  const [currentRes, previousRes] = await db.batch([stmtCurrent, stmtPrevious]);
  const currentRows = (currentRes.results ?? []) as RawWeatherRow[];
  const previousRows = (previousRes.results ?? []) as RawWeatherRow[];

  return {
    range,
    offset_hours: offsetHours,
    current: currentRows.map(mapWeatherRow),
    previous: previousRows.map(mapWeatherRow),
  };
}

/**
 * Fetch aggregated `hourly` or `daily` weather statistics looking back `days` days.
 */
export async function fetchWeatherStats(
  db: D1Database,
  period: StatsPeriod,
  days: number,
  nowMs?: number,
): Promise<WeatherStatsResponsePayload[]> {
  if (period !== "hourly" && period !== "daily") {
    throw new Error(`Unsupported stats period: ${JSON.stringify(period)}`);
  }

  const table =
    period === "hourly" ? "hourly_weather_stats" : "daily_weather_stats";
  const currentMs = nowMs ?? Date.now();
  const sinceMs = currentMs - days * MS_PER_DAY;

  const res = await db
    .prepare(
      `
      SELECT
        bucket,
        CASE WHEN temp_n > 0 THEN temp_sum / temp_n ELSE NULL END AS avg_temp,
        min_temp,
        max_temp,
        CASE WHEN humidity_n > 0 THEN humidity_sum / humidity_n ELSE NULL END AS avg_humidity,
        min_humidity,
        max_humidity,
        CASE WHEN pressure_n > 0 THEN pressure_sum / pressure_n ELSE NULL END AS avg_pressure,
        CASE WHEN wind_speed_n > 0 THEN wind_speed_sum / wind_speed_n ELSE NULL END AS avg_wind_speed,
        max_wind_speed,
        max_wind_gust,
        CASE WHEN rain_n > 0 THEN rain_sum ELSE NULL END AS total_rain,
        max_uv_index,
        CASE WHEN illuminance_n > 0 THEN illuminance_sum / illuminance_n ELSE NULL END AS avg_illuminance,
        sample_count
      FROM ${table}
      WHERE bucket >= ?1
      ORDER BY bucket ASC
    `,
    )
    .bind(sinceMs)
    .all<RawStatsRow>();

  return (res.results ?? []).map(mapStatsRow);
}
