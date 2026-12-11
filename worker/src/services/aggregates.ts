/**
 * Incremental NULL-safe upserts for `hourly_weather_stats` and `daily_weather_stats` in D1.
 * Both tables share identical column schemas; `hourly_weather_stats` buckets on UTC hours,
 * whereas `daily_weather_stats` buckets on DST-safe local midnight (`Europe/Madrid`).
 */

import type { WeatherIngestPayload } from "../types";
import {
  DEFAULT_TIMEZONE,
  getLocalDayStartUtcMs,
  getUtcHourBucketMs,
} from "../utils/time";

type StatsTableName = "hourly_weather_stats" | "daily_weather_stats";

function nullSafeMinUpdate(column: string): string {
  return `CASE
    WHEN ${column} IS NULL THEN excluded.${column}
    WHEN excluded.${column} IS NULL THEN ${column}
    ELSE MIN(${column}, excluded.${column})
  END`;
}

function nullSafeMaxUpdate(column: string): string {
  return `CASE
    WHEN ${column} IS NULL THEN excluded.${column}
    WHEN excluded.${column} IS NULL THEN ${column}
    ELSE MAX(${column}, excluded.${column})
  END`;
}

function buildStatsUpsertSql(table: StatsTableName): string {
  return `
    INSERT INTO ${table} (
      bucket,
      temp_sum, temp_n, min_temp, max_temp,
      humidity_sum, humidity_n, min_humidity, max_humidity,
      pressure_sum, pressure_n,
      wind_speed_sum, wind_speed_n, max_wind_speed,
      wind_dir_sum, wind_dir_n,
      max_wind_gust,
      rain_sum, rain_n,
      max_uv_index,
      illuminance_sum, illuminance_n,
      sample_count
    ) VALUES (
      ?1,
      COALESCE(?2, 0.0), CASE WHEN ?2 IS NOT NULL THEN 1 ELSE 0 END, ?2, ?2,
      COALESCE(?3, 0.0), CASE WHEN ?3 IS NOT NULL THEN 1 ELSE 0 END, ?3, ?3,
      COALESCE(?4, 0.0), CASE WHEN ?4 IS NOT NULL THEN 1 ELSE 0 END,
      COALESCE(?5, 0.0), CASE WHEN ?5 IS NOT NULL THEN 1 ELSE 0 END, ?5,
      COALESCE(?6, 0.0), CASE WHEN ?6 IS NOT NULL THEN 1 ELSE 0 END,
      ?7,
      COALESCE(?8, 0.0), CASE WHEN ?8 IS NOT NULL THEN 1 ELSE 0 END,
      ?9,
      COALESCE(?10, 0.0), CASE WHEN ?10 IS NOT NULL THEN 1 ELSE 0 END,
      1
    )
    ON CONFLICT(bucket) DO UPDATE SET
      temp_sum        = temp_sum + excluded.temp_sum,
      temp_n          = temp_n + excluded.temp_n,
      min_temp        = ${nullSafeMinUpdate("min_temp")},
      max_temp        = ${nullSafeMaxUpdate("max_temp")},
      humidity_sum    = humidity_sum + excluded.humidity_sum,
      humidity_n      = humidity_n + excluded.humidity_n,
      min_humidity    = ${nullSafeMinUpdate("min_humidity")},
      max_humidity    = ${nullSafeMaxUpdate("max_humidity")},
      pressure_sum    = pressure_sum + excluded.pressure_sum,
      pressure_n      = pressure_n + excluded.pressure_n,
      wind_speed_sum  = wind_speed_sum + excluded.wind_speed_sum,
      wind_speed_n    = wind_speed_n + excluded.wind_speed_n,
      max_wind_speed  = ${nullSafeMaxUpdate("max_wind_speed")},
      wind_dir_sum    = wind_dir_sum + excluded.wind_dir_sum,
      wind_dir_n      = wind_dir_n + excluded.wind_dir_n,
      max_wind_gust   = ${nullSafeMaxUpdate("max_wind_gust")},
      rain_sum        = rain_sum + excluded.rain_sum,
      rain_n          = rain_n + excluded.rain_n,
      max_uv_index    = ${nullSafeMaxUpdate("max_uv_index")},
      illuminance_sum = illuminance_sum + excluded.illuminance_sum,
      illuminance_n   = illuminance_n + excluded.illuminance_n,
      sample_count    = sample_count + 1
  `;
}

const HOURLY_UPSERT_SQL = buildStatsUpsertSql("hourly_weather_stats");
const DAILY_UPSERT_SQL = buildStatsUpsertSql("daily_weather_stats");

function bindStatsStatement(
  db: D1Database,
  sql: string,
  bucketMs: number,
  data: WeatherIngestPayload,
): D1PreparedStatement {
  return db
    .prepare(sql)
    .bind(
      bucketMs,
      data.temperature ?? null,
      data.humidity ?? null,
      data.pressure ?? null,
      data.wind_speed ?? null,
      data.wind_direction ?? null,
      data.wind_gust ?? null,
      data.rain ?? null,
      data.uv_index ?? null,
      data.illuminance ?? null,
    );
}

/**
 * Build a NULL-safe D1 prepared statement upserting `hourly_weather_stats` for `recordedAtMs` (10 bound params).
 */
export function buildHourlyStatsUpsert(
  db: D1Database,
  recordedAtMs: number,
  data: WeatherIngestPayload,
): D1PreparedStatement {
  const bucketMs = getUtcHourBucketMs(recordedAtMs);
  return bindStatsStatement(db, HOURLY_UPSERT_SQL, bucketMs, data);
}

/**
 * Build a NULL-safe D1 prepared statement upserting `daily_weather_stats` for the local calendar day
 * of `recordedAtMs` in `tzName` (10 bound params).
 */
export function buildDailyStatsUpsert(
  db: D1Database,
  recordedAtMs: number,
  data: WeatherIngestPayload,
  tzName: string = DEFAULT_TIMEZONE,
): D1PreparedStatement {
  const bucketMs = getLocalDayStartUtcMs(recordedAtMs, tzName);
  return bindStatsStatement(db, DAILY_UPSERT_SQL, bucketMs, data);
}
