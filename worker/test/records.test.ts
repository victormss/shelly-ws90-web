import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createWeatherRouter } from "../src/routes/weather";
import { WeatherIngestSchema } from "../src/schemas";
import {
  buildRecordBatches,
  buildRecordUpsertStatements,
  computePeriodKeys,
  rowsToRecordDict,
} from "../src/services/records";
import {
  fetchPeriodRecords,
  fetchRecordsSummary,
} from "../src/services/weatherQueries";
import type { Env } from "../src/types";

async function clearWeatherTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM weather_data"),
    db.prepare("DELETE FROM hourly_weather_stats"),
    db.prepare("DELETE FROM daily_weather_stats"),
    db.prepare("DELETE FROM weather_records"),
  ]);
}

function makeTestEnv(overrides?: Partial<Env>): Env {
  return {
    ...env,
    TZ: "Europe/Madrid",
    ...overrides,
  };
}

describe("records service & endpoints (parity with test_records.py)", () => {
  beforeEach(async () => {
    await clearWeatherTables(env.DB);
  });

  it("maps UTC 23:15 on 2026-11-25 to 2026-11-26 in Europe/Madrid (UTC+1)", () => {
    const dtMs = Date.UTC(2026, 10, 25, 23, 15, 0);
    expect(computePeriodKeys(dtMs, "Europe/Madrid")).toEqual({
      daily: "2026-11-26",
      weekly: "2026-W48",
      monthly: "2026-11",
      yearly: "2026",
      all_time: "all",
    });
  });

  it("keeps UTC 22:48 on 2026-11-25 on the same Madrid calendar day (23:48)", () => {
    const dtMs = Date.UTC(2026, 10, 25, 22, 48, 0);
    const keys = computePeriodKeys(dtMs, "Europe/Madrid");
    expect(keys.daily).toBe("2026-11-25");
    expect(keys.weekly).toBe("2026-W48");
  });

  it("formats ISO week boundaries cleanly (2026-01-01 -> 2026-W01)", () => {
    const dtMs = Date.UTC(2026, 0, 1, 12, 0, 0);
    const keys = computePeriodKeys(dtMs, "Europe/Madrid");
    expect(keys.weekly).toBe("2026-W01");
    expect(keys.daily).toBe("2026-01-01");
  });

  it("builds full max, min, and sum record batches across all 5 periods", () => {
    const dtMs = Date.UTC(2026, 10, 26, 12, 0, 0);
    const data = WeatherIngestSchema.parse({
      temperature: 15.5,
      humidity: 70.0,
      pressure: 1015.0,
      wind_speed: 10.0,
      wind_direction: 180.0,
      wind_gust: 22.0,
      rain: 0.4,
      uv_index: 3.0,
      illuminance: 20000.0,
    });

    const { maxRows, minRows, sumRows } = buildRecordBatches(
      dtMs,
      data,
      "Europe/Madrid",
    );
    expect(maxRows).toHaveLength(8 * 5);
    expect(minRows).toHaveLength(3 * 5);
    expect(sumRows).toHaveLength(1 * 5);
    for (const row of [...maxRows, ...minRows, ...sumRows]) {
      expect(row.recorded_at).toBe(dtMs);
    }
  });

  it("skips null/missing fields when building record batches", () => {
    const dtMs = Date.UTC(2026, 10, 26, 12, 0, 0);
    const empty = buildRecordBatches(
      dtMs,
      WeatherIngestSchema.parse({}),
      "Europe/Madrid",
    );
    expect(empty).toEqual({ maxRows: [], minRows: [], sumRows: [] });

    const partial = WeatherIngestSchema.parse({
      temperature: 12.0,
      uv_index: 2.0,
    });
    const partialBatches = buildRecordBatches(dtMs, partial, "Europe/Madrid");
    expect(partialBatches.maxRows).toHaveLength(2 * 5);
    expect(partialBatches.minRows).toHaveLength(1 * 5);
    expect(partialBatches.sumRows).toHaveLength(0);
  });

  it("converts D1 rows into RecordEntry dictionaries with ISO timestamps", () => {
    const tsMs = Date.UTC(2026, 10, 26, 11, 30, 0);
    const mapped = rowsToRecordDict([
      { metric: "temperature", stat_type: "max", value: 18.2, recorded_at: tsMs },
      { metric: "rain", stat_type: "sum", value: 1.4, recorded_at: tsMs },
    ]);

    expect(mapped.temperature_max).toEqual({
      value: 18.2,
      recorded_at: "2026-11-26T11:30:00.000Z",
    });
    expect(mapped.rain_sum).toEqual({
      value: 1.4,
      recorded_at: "2026-11-26T11:30:00.000Z",
    });
  });

  it("upserts extrema and cumulative rain records in D1 while chunking under 100 params", async () => {
    const t1 = Date.UTC(2026, 10, 26, 8, 0, 0);
    const t2 = Date.UTC(2026, 10, 26, 14, 0, 0);

    const reading1 = WeatherIngestSchema.parse({
      temperature: 10.0,
      humidity: 80.0,
      pressure: 1012.0,
      wind_speed: 12.0,
      wind_gust: 20.0,
      rain: 1.2,
      uv_index: 2.0,
      illuminance: 15000.0,
    });
    const stmts1 = buildRecordUpsertStatements(env.DB, t1, reading1, "Europe/Madrid");
    // 40 max rows (4 chunks: 12,12,12,4) + 15 min rows (2 chunks: 12,3) + 5 sum rows (1 chunk) = 7 statements
    expect(stmts1.length).toBe(7);
    await env.DB.batch(stmts1);

    const reading2 = WeatherIngestSchema.parse({
      temperature: 18.5, // new max, not new min
      humidity: 55.0, // new min, not new max
      pressure: 1018.0, // new max, not new min
      wind_speed: 8.0, // not new max
      wind_gust: 28.0, // new max
      rain: 0.8, // cumulative sum -> 2.0
      uv_index: 4.5, // new max
      illuminance: 10000.0, // not new max
    });
    await env.DB.batch(
      buildRecordUpsertStatements(env.DB, t2, reading2, "Europe/Madrid"),
    );

    const daily = await fetchPeriodRecords(env.DB, "daily", "Europe/Madrid", "2026-11-26");
    expect(daily.records.temperature_min).toEqual({
      value: 10.0,
      recorded_at: new Date(t1).toISOString(),
    });
    expect(daily.records.temperature_max).toEqual({
      value: 18.5,
      recorded_at: new Date(t2).toISOString(),
    });
    expect(daily.records.humidity_min).toEqual({
      value: 55.0,
      recorded_at: new Date(t2).toISOString(),
    });
    expect(daily.records.humidity_max).toEqual({
      value: 80.0,
      recorded_at: new Date(t1).toISOString(),
    });
    expect(daily.records.wind_gust_max).toEqual({
      value: 28.0,
      recorded_at: new Date(t2).toISOString(),
    });
    expect(daily.records.rain_sum.value).toBeCloseTo(2.0, 6);
    expect(daily.records.rain_sum.recorded_at).toBe(new Date(t2).toISOString());
  });

  it("skips D1 row writes on subsequent rain=0 readings in the same day while keeping rain_sum=0", async () => {
    const t1 = Date.UTC(2026, 10, 26, 9, 0, 0);
    const t2 = Date.UTC(2026, 10, 26, 9, 5, 0);
    const t3 = Date.UTC(2026, 10, 26, 9, 10, 0);

    const dry1 = WeatherIngestSchema.parse({ temperature: 14.0, rain: 0 });
    const firstResults = await env.DB.batch(
      buildRecordUpsertStatements(env.DB, t1, dry1, "Europe/Madrid"),
    );
    const firstSumMeta = firstResults[firstResults.length - 1].meta;
    expect(firstSumMeta.rows_written).toBe(5);

    const dry2 = WeatherIngestSchema.parse({ temperature: 14.0, rain: 0 });
    const secondResults = await env.DB.batch(
      buildRecordUpsertStatements(env.DB, t2, dry2, "Europe/Madrid"),
    );
    const secondSumMeta = secondResults[secondResults.length - 1].meta;
    expect(secondSumMeta.rows_written).toBe(0);

    let daily = await fetchPeriodRecords(env.DB, "daily", "Europe/Madrid", "2026-11-26");
    expect(daily.records.rain_sum).toEqual({
      value: 0,
      recorded_at: new Date(t1).toISOString(),
    });

    const wet3 = WeatherIngestSchema.parse({ rain: 2.5 });
    const thirdResults = await env.DB.batch(
      buildRecordUpsertStatements(env.DB, t3, wet3, "Europe/Madrid"),
    );
    expect(thirdResults[thirdResults.length - 1].meta.rows_written).toBe(5);

    daily = await fetchPeriodRecords(env.DB, "daily", "Europe/Madrid", "2026-11-26");
    expect(daily.records.rain_sum).toEqual({
      value: 2.5,
      recorded_at: new Date(t3).toISOString(),
    });
  });

  it("serves /api/weather/records and /api/weather/records/summary against real D1", async () => {
    const prevDayMs = Date.UTC(2026, 10, 25, 22, 0, 0); // 2026-11-25 23:00 Madrid
    const currDayMs = Date.UTC(2026, 10, 26, 10, 0, 0); // 2026-11-26 11:00 Madrid

    await env.DB.batch([
      ...buildRecordUpsertStatements(
        env.DB,
        prevDayMs,
        WeatherIngestSchema.parse({ temperature: 6.3 }),
        "Europe/Madrid",
      ),
      ...buildRecordUpsertStatements(
        env.DB,
        currDayMs,
        WeatherIngestSchema.parse({ temperature: 10.1 }),
        "Europe/Madrid",
      ),
    ]);

    const app = createWeatherRouter({ nowFn: () => currDayMs });
    const testEnv = makeTestEnv();

    const periodRes = await app.fetch(
      new Request(
        "https://records-test-1.example.com/api/weather/records?period=daily&key=2026-11-25",
      ),
      testEnv,
    );
    expect(periodRes.status).toBe(200);
    const periodBody = (await periodRes.json()) as {
      period_type: string;
      period_key: string;
      records: Record<string, { value: number; recorded_at: string }>;
      available_keys: string[];
    };
    expect(periodBody.period_type).toBe("daily");
    expect(periodBody.period_key).toBe("2026-11-25");
    expect(periodBody.records.temperature_min.value).toBe(6.3);
    expect(periodBody.available_keys).toEqual(["2026-11-26", "2026-11-25"]);

    const summaryRes = await app.fetch(
      new Request("https://records-test-1.example.com/api/weather/records/summary"),
      testEnv,
    );
    expect(summaryRes.status).toBe(200);
    const summaryBody = (await summaryRes.json()) as {
      timezone: string;
      daily: {
        period_key: string;
        records: Record<string, { value: number }>;
        available_keys: string[];
      };
      weekly: { period_key: string; records: Record<string, { value: number }> };
      monthly: { period_key: string };
      yearly: { period_key: string };
      all_time: {
        period_key: string;
        records: Record<string, { value: number }>;
      };
    };
    expect(summaryBody.timezone).toBe("Europe/Madrid");
    expect(summaryBody.daily.period_key).toBe("2026-11-26");
    expect(summaryBody.daily.records.temperature_max.value).toBe(10.1);
    expect(summaryBody.daily.available_keys).toEqual(["2026-11-26", "2026-11-25"]);
    expect(summaryBody.weekly.records.temperature_min.value).toBe(6.3);
    expect(summaryBody.all_time.period_key).toBe("all");
    expect(summaryBody.all_time.records.temperature_max.value).toBe(10.1);

    const directSummary = await fetchRecordsSummary(env.DB, "Europe/Madrid", currDayMs);
    expect(directSummary.yearly.period_key).toBe("2026");
  });
});
