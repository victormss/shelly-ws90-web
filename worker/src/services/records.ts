/**
 * Persistent historical weather records service for Cloudflare D1 (`weather_records`).
 * Mirrors `weather-api/app/services/records.py` while respecting D1's <= 100 bound-parameter limit
 * and skipping redundant no-op updates when `rain = 0`.
 */

import {
  PERIOD_TYPES,
  type PeriodType,
  type RecordEntryPayload,
  type WeatherIngestPayload,
} from "../types";
import {
  computePeriodKeys,
  DEFAULT_TIMEZONE,
  toIsoTimestamp,
} from "../utils/time";

export { PERIOD_TYPES, computePeriodKeys };

export const MAX_METRICS = [
  "temperature",
  "humidity",
  "pressure",
  "wind_speed",
  "wind_gust",
  "rain",
  "uv_index",
  "illuminance",
] as const;

export const MIN_METRICS = [
  "temperature",
  "humidity",
  "pressure",
] as const;

export const SUM_METRICS = ["rain"] as const;

export type RecordStatType = "min" | "max" | "sum";

/**
 * Maximum rows bound in a single multi-row `INSERT INTO weather_records` statement.
 * Each row binds 7 parameters (`12 * 7 = 84 <= 100`, staying safely under D1's 100-parameter cap).
 */
export const MAX_ROWS_PER_UPSERT_STATEMENT = 12;

export interface RecordBatchRow {
  period_type: PeriodType;
  period_key: string;
  metric: string;
  stat_type: RecordStatType;
  value: number;
  recorded_at: number;
}

function buildRowsForStat<M extends keyof WeatherIngestPayload & string>(
  periodKeys: Record<PeriodType, string>,
  metrics: readonly M[],
  statType: RecordStatType,
  data: WeatherIngestPayload,
  recordedAtMs: number,
): RecordBatchRow[] {
  const rows: RecordBatchRow[] = [];

  for (const metric of metrics) {
    const rawValue = data[metric];
    if (rawValue === null || rawValue === undefined) {
      continue;
    }
    const numericValue = Number(rawValue);
    for (const periodType of PERIOD_TYPES) {
      rows.push({
        period_type: periodType,
        period_key: periodKeys[periodType],
        metric,
        stat_type: statType,
        value: numericValue,
        recorded_at: recordedAtMs,
      });
    }
  }

  return rows;
}

/**
 * Build `{ maxRows, minRows, sumRows }` upsert batches for a single weather reading
 * across all 5 time horizons in `tzName` (1:1 parity with `build_record_batches` in `records.py`).
 */
export function buildRecordBatches(
  recordedAtMs: number,
  data: WeatherIngestPayload,
  tzName: string = DEFAULT_TIMEZONE,
): {
  maxRows: RecordBatchRow[];
  minRows: RecordBatchRow[];
  sumRows: RecordBatchRow[];
} {
  const periodKeys = computePeriodKeys(recordedAtMs, tzName);
  const maxRows = buildRowsForStat(
    periodKeys,
    MAX_METRICS,
    "max",
    data,
    recordedAtMs,
  );
  const minRows = buildRowsForStat(
    periodKeys,
    MIN_METRICS,
    "min",
    data,
    recordedAtMs,
  );
  const sumRows = buildRowsForStat(
    periodKeys,
    SUM_METRICS,
    "sum",
    data,
    recordedAtMs,
  );

  return { maxRows, minRows, sumRows };
}

function chunkRows<T>(rows: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += chunkSize) {
    chunks.push(rows.slice(i, i + chunkSize));
  }
  return chunks;
}

function buildExtremaStatements(
  db: D1Database,
  rows: readonly RecordBatchRow[],
  isMax: boolean,
  updatedAtMs: number,
): D1PreparedStatement[] {
  if (rows.length === 0) {
    return [];
  }

  const comparator = isMax ? ">" : "<";
  const statements: D1PreparedStatement[] = [];

  for (const chunk of chunkRows(rows, MAX_ROWS_PER_UPSERT_STATEMENT)) {
    const placeholders = chunk
      .map(() => "(?, ?, ?, ?, ?, ?, ?)")
      .join(", ");

    const sql = `
      INSERT INTO weather_records (
        period_type, period_key, metric, stat_type, value, recorded_at, updated_at
      ) VALUES ${placeholders}
      ON CONFLICT(period_type, period_key, metric, stat_type) DO UPDATE SET
        value = excluded.value,
        recorded_at = excluded.recorded_at,
        updated_at = excluded.updated_at
      WHERE excluded.value ${comparator} weather_records.value
    `;

    const bindValues: Array<string | number> = [];
    for (const row of chunk) {
      bindValues.push(
        row.period_type,
        row.period_key,
        row.metric,
        row.stat_type,
        row.value,
        row.recorded_at,
        updatedAtMs,
      );
    }

    statements.push(db.prepare(sql).bind(...bindValues));
  }

  return statements;
}

function buildSumStatements(
  db: D1Database,
  rows: readonly RecordBatchRow[],
  updatedAtMs: number,
): D1PreparedStatement[] {
  if (rows.length === 0) {
    return [];
  }

  const statements: D1PreparedStatement[] = [];

  for (const chunk of chunkRows(rows, MAX_ROWS_PER_UPSERT_STATEMENT)) {
    const placeholders = chunk
      .map(() => "(?, ?, ?, ?, ?, ?, ?)")
      .join(", ");

    const sql = `
      INSERT INTO weather_records (
        period_type, period_key, metric, stat_type, value, recorded_at, updated_at
      ) VALUES ${placeholders}
      ON CONFLICT(period_type, period_key, metric, stat_type) DO UPDATE SET
        value = weather_records.value + excluded.value,
        recorded_at = CASE
          WHEN excluded.value > 0 THEN excluded.recorded_at
          ELSE weather_records.recorded_at
        END,
        updated_at = excluded.updated_at
      WHERE excluded.value > 0
    `;

    const bindValues: Array<string | number> = [];
    for (const row of chunk) {
      bindValues.push(
        row.period_type,
        row.period_key,
        row.metric,
        row.stat_type,
        row.value,
        row.recorded_at,
        updatedAtMs,
      );
    }

    statements.push(db.prepare(sql).bind(...bindValues));
  }

  return statements;
}

/**
 * Build atomic D1 prepared statements to upsert `max`, `min`, and `sum` records for a reading.
 * Every generated statement binds at most 84 parameters (`<= 100` D1 limit) and is intended
 * to run inside `db.batch([...])`.
 */
export function buildRecordUpsertStatements(
  db: D1Database,
  recordedAtMs: number,
  data: WeatherIngestPayload,
  tzName: string = DEFAULT_TIMEZONE,
  updatedAtMs: number = recordedAtMs,
): D1PreparedStatement[] {
  const { maxRows, minRows, sumRows } = buildRecordBatches(
    recordedAtMs,
    data,
    tzName,
  );

  return [
    ...buildExtremaStatements(db, maxRows, true, updatedAtMs),
    ...buildExtremaStatements(db, minRows, false, updatedAtMs),
    ...buildSumStatements(db, sumRows, updatedAtMs),
  ];
}

/**
 * Convert D1 `weather_records` rows into a dictionary keyed by `<metric>_<stat_type>`.
 */
export function rowsToRecordDict(
  rows: ReadonlyArray<{
    metric: string;
    stat_type: string;
    value: number;
    recorded_at: number;
  }>,
): Record<string, RecordEntryPayload> {
  const records: Record<string, RecordEntryPayload> = {};
  for (const row of rows) {
    const key = `${row.metric}_${row.stat_type}`;
    records[key] = {
      value: Number(row.value),
      recorded_at: toIsoTimestamp(Number(row.recorded_at)),
    };
  }
  return records;
}
