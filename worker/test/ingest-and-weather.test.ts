import { env } from "cloudflare:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHealthRouter } from "../src/routes/health";
import { createIngestRouter, registerIngestRoutes } from "../src/routes/ingest";
import { createWeatherRouter, registerWeatherRoutes } from "../src/routes/weather";
import { WeatherIngestSchema } from "../src/schemas";
import {
  degreesToCardinal,
  fetchCurrentWeather,
  fetchPeriodRecords,
  fetchTodaySummary,
} from "../src/services/weatherQueries";
import type { Env, WeatherIngestPayload } from "../src/types";

const TEST_SECRET = "test-secret-key-for-testing-only";

let originCounter = 0;
function nextTestOrigin(): string {
  originCounter += 1;
  return `https://weather-test-${originCounter}.example.com`;
}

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
    API_SECRET_KEY: TEST_SECRET,
    APP_VERSION: "1.0.0",
    TZ: "Europe/Madrid",
    ...overrides,
  };
}

describe("WeatherIngestSchema validation (parity with test_health.py)", () => {
  it("accepts valid full and partial payloads", () => {
    const full = WeatherIngestSchema.parse({
      temperature: 22.5,
      humidity: 65.0,
      pressure: 1013.25,
      wind_speed: 12.3,
      wind_direction: 180.0,
      wind_gust: 25.1,
      rain: 0.0,
      uv_index: 3.0,
      illuminance: 45000.0,
    });
    expect(full.temperature).toBe(22.5);
    expect(full.humidity).toBe(65.0);
    expect(full.pressure).toBe(1013.25);

    const partial = WeatherIngestSchema.parse({ temperature: 20.0 });
    expect(partial.temperature).toBe(20.0);
    expect(partial.humidity).toBeNull();
    expect(partial.rain).toBeNull();
  });

  it("rejects out-of-range physical values and non-finite numbers", () => {
    expect(WeatherIngestSchema.safeParse({ temperature: 100.0 }).success).toBe(false);
    expect(WeatherIngestSchema.safeParse({ temperature: -80.0 }).success).toBe(false);
    expect(WeatherIngestSchema.safeParse({ humidity: 150.0 }).success).toBe(false);
    expect(WeatherIngestSchema.safeParse({ pressure: 750.0 }).success).toBe(false);
    expect(WeatherIngestSchema.safeParse({ wind_direction: 361.0 }).success).toBe(false);
    expect(WeatherIngestSchema.safeParse({ rain: -0.1 }).success).toBe(false);
    expect(WeatherIngestSchema.safeParse({ temperature: Number.NaN }).success).toBe(false);
    expect(WeatherIngestSchema.safeParse({ rain: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(WeatherIngestSchema.safeParse({ rain: Number.NEGATIVE_INFINITY }).success).toBe(false);
  });
});

describe("health check route (/api/health)", () => {
  it("returns healthy status when D1 SELECT 1 succeeds", async () => {
    const app = createHealthRouter();
    const res = await app.fetch(
      new Request(`${nextTestOrigin()}/api/health`),
      makeTestEnv({ APP_VERSION: "2.3.4" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "healthy",
      version: "2.3.4",
      database: "connected",
    });
  });

  it("returns degraded status when D1 query throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const brokenDb = {
      prepare: () => ({
        first: async () => {
          throw new Error("D1 unavailable");
        },
      }),
    } as unknown as D1Database;

    const app = createHealthRouter();
    const res = await app.fetch(
      new Request(`${nextTestOrigin()}/api/health`),
      makeTestEnv({ DB: brokenDb, APP_VERSION: undefined }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "degraded",
      version: "1.0.0",
      database: "disconnected",
    });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });
});

describe("weatherQueries helpers (parity with test_weather_queries.py)", () => {
  beforeEach(async () => {
    await clearWeatherTables(env.DB);
  });

  it("converts degrees to Spanish cardinal abbreviations and full names", () => {
    const abbrCases: Array<[number, string]> = [
      [0.0, "N"],
      [22.4, "N"],
      [337.5, "N"],
      [359.9, "N"],
      [45.0, "NE"],
      [90.0, "E"],
      [135.0, "SE"],
      [180.0, "S"],
      [225.0, "SO"],
      [270.0, "O"],
      [315.0, "NO"],
      [360.0, "N"],
      [405.0, "NE"],
      [720.0, "N"],
      [-45.0, "NO"],
      [-90.0, "O"],
      [-180.0, "S"],
    ];
    for (const [deg, expected] of abbrCases) {
      expect(degreesToCardinal(deg)).toBe(expected);
    }

    const fullCases: Array<[number, string]> = [
      [0.0, "norte"],
      [45.0, "noreste"],
      [90.0, "este"],
      [135.0, "sureste"],
      [180.0, "sur"],
      [225.0, "suroeste"],
      [270.0, "oeste"],
      [315.0, "noroeste"],
    ];
    for (const [deg, expected] of fullCases) {
      expect(degreesToCardinal(deg, true)).toBe(expected);
    }

    for (const invalid of [
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(degreesToCardinal(invalid)).toBe("N/D");
      expect(degreesToCardinal(invalid, true)).toBe("N/D");
    }
  });

  it("fetchCurrentWeather returns null when empty and maps latest row when populated", async () => {
    expect(await fetchCurrentWeather(env.DB)).toBeNull();

    const ts1 = Date.UTC(2026, 11, 2, 10, 0, 0);
    const ts2 = Date.UTC(2026, 11, 2, 10, 15, 0);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO weather_data (ts, temperature) VALUES (?1, ?2)",
      ).bind(ts1, 15.0),
      env.DB.prepare(
        `INSERT INTO weather_data (
          ts, temperature, humidity, pressure,
          wind_speed, wind_direction, wind_gust,
          rain, uv_index, illuminance
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      ).bind(ts2, 19.4, 62.0, 1016.2, 11.5, 225.0, 24.0, 0.2, 3.1, 28500.0),
    ]);

    const current = await fetchCurrentWeather(env.DB);
    expect(current).toEqual({
      time: "2026-12-02T10:15:00.000Z",
      temperature: 19.4,
      humidity: 62.0,
      pressure: 1016.2,
      wind_speed: 11.5,
      wind_direction: 225.0,
      wind_gust: 24.0,
      rain: 0.2,
      uv_index: 3.1,
      illuminance: 28500.0,
    });
  });

  it("fetchPeriodRecords rejects unsupported period types", async () => {
    await expect(
      fetchPeriodRecords(env.DB, "hourly" as never, "Europe/Madrid"),
    ).rejects.toThrow("Unsupported period type");
  });

  it("fetchTodaySummary returns both current reading and daily records", async () => {
    const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);
    const recMs = Date.UTC(2026, 11, 2, 7, 30, 0);

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO weather_data (
          ts, temperature, humidity, pressure,
          wind_speed, wind_direction, wind_gust,
          rain, uv_index, illuminance
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
      ).bind(nowMs, 16.0, 70.0, 1012.0, 8.0, 90.0, 14.0, 0.0, 2.0, 15000.0),
      env.DB.prepare(
        `INSERT INTO weather_records (
          period_type, period_key, metric, stat_type, value, recorded_at, updated_at
        ) VALUES
          ('daily', '2026-12-02', 'temperature', 'min', 5.4, ?1, ?1),
          ('daily', '2026-12-02', 'temperature', 'max', 16.8, ?2, ?2)`,
      ).bind(recMs, nowMs),
    ]);

    const summary = await fetchTodaySummary(env.DB, "Europe/Madrid", nowMs);
    expect(Object.keys(summary).sort()).toEqual(["current", "daily"]);
    expect(summary.current?.temperature).toBe(16.0);
    expect(summary.daily.period_type).toBe("daily");
    expect(summary.daily.records.temperature_min.value).toBe(5.4);
    expect(summary.daily.records.temperature_max.value).toBe(16.8);
    expect(summary.daily.available_keys).toEqual(["2026-12-02"]);
  });
});

describe("POST /api/weather/ingest & /api/weather/* end-to-end with D1", () => {
  beforeEach(async () => {
    await clearWeatherTables(env.DB);
  });

  it("enforces Bearer auth before validation and rejects invalid tokens with 403", async () => {
    const app = createIngestRouter();
    const origin = nextTestOrigin();

    // Missing Authorization header (even with invalid payload -> 403 first)
    const missingRes = await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ temperature: 999 }),
      }),
      makeTestEnv(),
    );
    expect(missingRes.status).toBe(403);
    expect(await missingRes.json()).toEqual({ detail: "Not authenticated" });

    // Non-Bearer scheme
    const basicRes = await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ temperature: 20.0 }),
      }),
      makeTestEnv(),
    );
    expect(basicRes.status).toBe(403);
    expect(await basicRes.json()).toEqual({ detail: "Not authenticated" });

    // Wrong Bearer token
    const wrongRes = await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: "Bearer wrong-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ temperature: 20.0 }),
      }),
      makeTestEnv(),
    );
    expect(wrongRes.status).toBe(403);
    expect(await wrongRes.json()).toEqual({ detail: "Invalid API key" });
  });

  it("returns 422 for out-of-range or non-numeric ingest fields and 400/422 for malformed JSON", async () => {
    const app = createIngestRouter();
    const origin = nextTestOrigin();

    const outOfRangeRes = await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ temperature: 100.0, humidity: 150.0 }),
      }),
      makeTestEnv(),
    );
    expect(outOfRangeRes.status).toBe(422);

    const nonNumericRes = await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ temperature: "warm" }),
      }),
      makeTestEnv(),
    );
    expect(nonNumericRes.status).toBe(422);

    const malformedRes = await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: '{"temperature": NaN}',
      }),
      makeTestEnv(),
    );
    expect([400, 422]).toContain(malformedRes.status);
  });

  it("handles partial/NULL ingests accurately in hourly & daily stats without skewing averages", async () => {
    let nowMs = Date.UTC(2026, 11, 10, 14, 10, 0);
    const app = new OpenAPIHono<{ Bindings: Env }>();
    registerIngestRoutes(app, { nowFn: () => nowMs });
    registerWeatherRoutes(app, { nowFn: () => nowMs });

    const origin = nextTestOrigin();
    const testEnv = makeTestEnv();

    const post1 = await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          temperature: 20.0,
          humidity: 50.0,
          rain: 1.5,
        }),
      }),
      testEnv,
    );
    expect(post1.status).toBe(200);

    // Advance 5 minutes in the same UTC hour & local day, with NULL temp & rain
    nowMs += 5 * 60 * 1000;
    const post2 = await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          temperature: null,
          humidity: 60.0,
          rain: null,
        }),
      }),
      testEnv,
    );
    expect(post2.status).toBe(200);

    for (const url of [
      `${origin}/api/weather/stats?period=daily&days=7`,
      `${origin}/api/weather/stats?period=hourly&days=1`,
    ]) {
      const statsRes = await app.fetch(new Request(url), testEnv);
      expect(statsRes.status).toBe(200);
      const stats = (await statsRes.json()) as Array<{
        avg_temp: number | null;
        min_temp: number | null;
        max_temp: number | null;
        avg_humidity: number | null;
        min_humidity: number | null;
        max_humidity: number | null;
        total_rain: number | null;
        sample_count: number;
      }>;
      expect(stats).toHaveLength(1);
      expect(stats[0].avg_temp).toBe(20.0);
      expect(stats[0].min_temp).toBe(20.0);
      expect(stats[0].max_temp).toBe(20.0);
      expect(stats[0].avg_humidity).toBe(55.0);
      expect(stats[0].min_humidity).toBe(50.0);
      expect(stats[0].max_humidity).toBe(60.0);
      expect(stats[0].total_rain).toBe(1.5);
      expect(stats[0].sample_count).toBe(2);
    }
  });

  it("purges /api/weather/current edge cache immediately on POST /api/weather/ingest", async () => {
    let nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
    const app = new OpenAPIHono<{ Bindings: Env }>();
    registerIngestRoutes(app, { nowFn: () => nowMs });
    registerWeatherRoutes(app, { nowFn: () => nowMs });

    const origin = nextTestOrigin();
    const testEnv = makeTestEnv();

    // Prime empty cache
    const res0 = await app.fetch(new Request(`${origin}/api/weather/current`), testEnv);
    expect(res0.status).toBe(200);
    expect(await res0.json()).toBeNull();

    // First ingest purges cache
    await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ temperature: 17.5 }),
      }),
      testEnv,
    );

    const res1 = await app.fetch(new Request(`${origin}/api/weather/current`), testEnv);
    expect(res1.status).toBe(200);
    expect((await res1.json() as { temperature: number }).temperature).toBe(17.5);

    // Second ingest purges cache again
    nowMs += 60_000;
    await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ temperature: 19.2 }),
      }),
      testEnv,
    );

    const res2 = await app.fetch(new Request(`${origin}/api/weather/current`), testEnv);
    expect(res2.status).toBe(200);
    expect((await res2.json() as { temperature: number }).temperature).toBe(19.2);
  });

  it("invokes onAlertHook via waitUntil (or await fallback) only when TELEGRAM_BOT_TOKEN is set", async () => {
    const fixedNow = Date.UTC(2026, 11, 10, 15, 0, 0);
    let currentNow = fixedNow;
    const received: Array<{ data: WeatherIngestPayload; ts: number }> = [];
    const onAlertHook = vi.fn(
      async (_env: Env, data: WeatherIngestPayload, ts: number) => {
        received.push({ data, ts });
      },
    );

    const app = createIngestRouter({
      nowFn: () => currentNow,
      onAlertHook,
    });
    const origin = nextTestOrigin();

    // Without TELEGRAM_BOT_TOKEN -> hook is not invoked
    const noTgRes = await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ temperature: 25.0 }),
      }),
      makeTestEnv({ TELEGRAM_BOT_TOKEN: undefined }),
    );
    expect(noTgRes.status).toBe(200);
    expect(onAlertHook).not.toHaveBeenCalled();

    // With TELEGRAM_BOT_TOKEN and NO ExecutionContext -> fallback await invokes hook cleanly
    currentNow = fixedNow + 1000;
    const noCtxRes = await app.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ temperature: 31.0 }),
      }),
      makeTestEnv({ TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN" }),
    );
    expect(noCtxRes.status).toBe(200);
    expect(onAlertHook).toHaveBeenCalledTimes(1);
    expect(received[0].data.temperature).toBe(31.0);
    expect(received[0].ts).toBe(fixedNow + 1000);

    // With TELEGRAM_BOT_TOKEN and a strict ExecutionContext checking receiver `this`
    const waitUntilPromises: Promise<unknown>[] = [];
    const strictExecCtx = {
      waitUntil(promise: Promise<unknown>) {
        if (this !== strictExecCtx) {
          throw new TypeError("Illegal invocation");
        }
        waitUntilPromises.push(promise);
      },
      passThroughOnException() {
        // no-op
      },
    } as unknown as ExecutionContext;

    const app2 = createIngestRouter({
      nowFn: () => fixedNow + 2000,
      onAlertHook,
    });
    const withCtxRes = await app2.fetch(
      new Request(`${origin}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ temperature: 33.0 }),
      }),
      makeTestEnv({ TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN" }),
      strictExecCtx,
    );
    expect(withCtxRes.status).toBe(200);
    expect(waitUntilPromises).toHaveLength(1);
    await Promise.all(waitUntilPromises);
    expect(onAlertHook).toHaveBeenCalledTimes(2);
    expect(received[1].data.temperature).toBe(33.0);
  });

  it("queries /api/weather/history across short, 7d, and 30d ranges preserving wind_direction", async () => {
    const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
    let currentIngestMs = nowMs - 10 * 24 * 3_600_000; // 10 days ago (inside 30d, outside 7d)

    const app = new OpenAPIHono<{ Bindings: Env }>();
    registerIngestRoutes(app, { nowFn: () => currentIngestMs });
    registerWeatherRoutes(app, { nowFn: () => nowMs });
    const origin = nextTestOrigin();
    const testEnv = makeTestEnv();

    const postReading = async (tsMs: number, payload: Record<string, number>) => {
      currentIngestMs = tsMs;
      const res = await app.fetch(
        new Request(`${origin}/api/weather/ingest`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TEST_SECRET}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
        testEnv,
      );
      expect(res.status).toBe(200);
    };

    // 10 days ago: two readings in the same UTC hour -> wind_direction avg = 200
    const tenDaysAgo = nowMs - 10 * 86_400_000;
    await postReading(tenDaysAgo, {
      temperature: 14.0,
      wind_direction: 180.0,
      wind_gust: 20.0,
      rain: 0.5,
    });
    await postReading(tenDaysAgo + 10 * 60_000, {
      temperature: 16.0,
      wind_direction: 220.0,
      wind_gust: 30.0,
      rain: 1.0,
    });

    // 2 days ago (inside 7d)
    const twoDaysAgo = nowMs - 2 * 86_400_000;
    await postReading(twoDaysAgo, {
      temperature: 18.0,
      wind_direction: 90.0,
      wind_gust: 15.0,
      rain: 0.0,
    });

    // 30 minutes ago (inside 1h)
    const thirtyMinsAgo = nowMs - 30 * 60_000;
    await postReading(thirtyMinsAgo, {
      temperature: 21.5,
      wind_direction: 270.0,
      wind_gust: 12.0,
      rain: 0.0,
    });

    // 1h range returns raw recent row only
    const res1h = await app.fetch(
      new Request(`${origin}/api/weather/history?range=1h`),
      testEnv,
    );
    expect(res1h.status).toBe(200);
    const data1h = (await res1h.json()) as Array<{
      time: string;
      temperature: number;
      wind_direction: number;
    }>;
    expect(data1h).toHaveLength(1);
    expect(data1h[0].time).toBe(new Date(thirtyMinsAgo).toISOString());
    expect(data1h[0].temperature).toBe(21.5);
    expect(data1h[0].wind_direction).toBe(270.0);

    // 7d range returns 15-min bucketed rows from last 7 days
    const res7d = await app.fetch(
      new Request(`${origin}/api/weather/history?range=7d`),
      testEnv,
    );
    expect(res7d.status).toBe(200);
    const data7d = (await res7d.json()) as Array<{
      temperature: number;
      wind_direction: number;
    }>;
    expect(data7d).toHaveLength(2);
    expect(data7d[0].wind_direction).toBe(90.0);
    expect(data7d[1].wind_direction).toBe(270.0);

    // 30d range queries hourly_weather_stats and preserves wind_direction accurately
    const res30d = await app.fetch(
      new Request(`${origin}/api/weather/history?range=30d`),
      testEnv,
    );
    expect(res30d.status).toBe(200);
    const data30d = (await res30d.json()) as Array<{
      temperature: number;
      wind_direction: number;
      wind_gust: number;
      rain: number;
    }>;
    expect(data30d).toHaveLength(3);
    expect(data30d[0].temperature).toBe(15.0);
    expect(data30d[0].wind_direction).toBe(200.0);
    expect(data30d[0].wind_gust).toBe(30.0);
    expect(data30d[0].rain).toBe(1.5);
    expect(data30d[1].wind_direction).toBe(90.0);
    expect(data30d[2].wind_direction).toBe(270.0);
  });

  it("queries /api/weather/history/compare returning current and previous-day series", async () => {
    const nowMs = Date.UTC(2026, 11, 14, 15, 0, 0);
    let currentIngestMs = nowMs;

    const app = new OpenAPIHono<{ Bindings: Env }>();
    registerIngestRoutes(app, { nowFn: () => currentIngestMs });
    registerWeatherRoutes(app, { nowFn: () => nowMs });
    const origin = nextTestOrigin();
    const testEnv = makeTestEnv();

    const postReading = async (tsMs: number, payload: Record<string, number>) => {
      currentIngestMs = tsMs;
      const res = await app.fetch(
        new Request(`${origin}/api/weather/ingest`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TEST_SECRET}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
        testEnv,
      );
      expect(res.status).toBe(200);
    };

    const HOUR = 3_600_000;
    const DAY = 86_400_000;

    // 50 hours ago: outside both 24h windows
    await postReading(nowMs - 50 * HOUR, { temperature: 5.0 });
    // Yesterday early (30h ago): inside 24h previous window, outside 1h previous window
    await postReading(nowMs - 30 * HOUR, { temperature: 11.2, wind_speed: 9.0 });
    // Yesterday matching recent hour (24h 30m ago): inside both 24h and 1h previous windows
    await postReading(nowMs - DAY - 30 * 60_000, {
      temperature: 14.5,
      wind_speed: 12.0,
    });
    // Today early (6h ago): inside 24h current window, outside 1h current window
    await postReading(nowMs - 6 * HOUR, { temperature: 13.0, wind_speed: 7.5 });
    // Today recent (30m ago): inside both 24h and 1h current windows
    await postReading(nowMs - 30 * 60_000, {
      temperature: 16.8,
      wind_speed: 15.0,
      wind_gust: 26.0,
    });

    const res24h = await app.fetch(
      new Request(`${origin}/api/weather/history/compare?range=24h`),
      testEnv,
    );
    expect(res24h.status).toBe(200);
    const data24h = (await res24h.json()) as {
      range: string;
      offset_hours: number;
      current: Array<{ time: string; temperature: number }>;
      previous: Array<{ time: string; temperature: number }>;
    };
    expect(data24h.range).toBe("24h");
    expect(data24h.offset_hours).toBe(24);
    expect(data24h.current.map((r) => r.temperature)).toEqual([13.0, 16.8]);
    expect(data24h.previous.map((r) => r.temperature)).toEqual([11.2, 14.5]);

    const res1h = await app.fetch(
      new Request(`${origin}/api/weather/history/compare?range=1h`),
      testEnv,
    );
    expect(res1h.status).toBe(200);
    const data1h = (await res1h.json()) as {
      range: string;
      offset_hours: number;
      current: Array<{ temperature: number }>;
      previous: Array<{ temperature: number }>;
    };
    expect(data1h.range).toBe("1h");
    expect(data1h.offset_hours).toBe(24);
    expect(data1h.current.map((r) => r.temperature)).toEqual([16.8]);
    expect(data1h.previous.map((r) => r.temperature)).toEqual([14.5]);
  });

  it("queries /api/weather/history/compare for 7d and 30d periods with matching offsets", async () => {
    const nowMs = Date.UTC(2026, 11, 14, 15, 0, 0);
    let currentIngestMs = nowMs;

    const app = new OpenAPIHono<{ Bindings: Env }>();
    registerIngestRoutes(app, { nowFn: () => currentIngestMs });
    registerWeatherRoutes(app, { nowFn: () => nowMs });
    const origin = nextTestOrigin();
    const testEnv = makeTestEnv();

    const postReading = async (tsMs: number, payload: Record<string, number>) => {
      currentIngestMs = tsMs;
      const res = await app.fetch(
        new Request(`${origin}/api/weather/ingest`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TEST_SECRET}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
        testEnv,
      );
      expect(res.status).toBe(200);
    };

    const DAY = 86_400_000;

    // 70 days ago: outside both 30d windows
    await postReading(nowMs - 70 * DAY, { temperature: 25.0, wind_direction: 45.0 });
    // 45 days ago: inside 30d previous window ([-60d, -30d])
    await postReading(nowMs - 45 * DAY, { temperature: 19.0, wind_direction: 120.0 });
    // 10 days ago: inside 7d previous window ([-14d, -7d]) and 30d current window
    await postReading(nowMs - 10 * DAY, { temperature: 11.0, wind_direction: 180.0 });
    // 2 days ago: inside 7d current window and 30d current window
    await postReading(nowMs - 2 * DAY, { temperature: 14.0, wind_direction: 270.0 });

    const res7d = await app.fetch(
      new Request(`${origin}/api/weather/history/compare?range=7d`),
      testEnv,
    );
    expect(res7d.status).toBe(200);
    const data7d = (await res7d.json()) as {
      range: string;
      offset_hours: number;
      current: Array<{ temperature: number; wind_direction: number }>;
      previous: Array<{ temperature: number; wind_direction: number }>;
    };
    expect(data7d.range).toBe("7d");
    expect(data7d.offset_hours).toBe(168);
    expect(data7d.current.map((r) => r.temperature)).toEqual([14.0]);
    expect(data7d.previous.map((r) => r.temperature)).toEqual([11.0]);

    const res30d = await app.fetch(
      new Request(`${origin}/api/weather/history/compare?range=30d`),
      testEnv,
    );
    expect(res30d.status).toBe(200);
    const data30d = (await res30d.json()) as {
      range: string;
      offset_hours: number;
      current: Array<{ temperature: number; wind_direction: number }>;
      previous: Array<{ temperature: number; wind_direction: number }>;
    };
    expect(data30d.range).toBe("30d");
    expect(data30d.offset_hours).toBe(720);
    expect(data30d.current.map((r) => r.temperature)).toEqual([11.0, 14.0]);
    expect(data30d.previous.map((r) => r.temperature)).toEqual([19.0]);
    expect(data30d.previous[0].wind_direction).toBe(120.0);
  });

  it("returns 422 for invalid query parameters across /history, /history/compare, /stats, and /records", async () => {
    const app = createWeatherRouter();
    const origin = nextTestOrigin();
    const testEnv = makeTestEnv();

    const invalidRequests = [
      `${origin}/api/weather/history?range=99d`,
      `${origin}/api/weather/history/compare?range=99d`,
      `${origin}/api/weather/history/compare?range=invalid`,
      `${origin}/api/weather/stats?days=0`,
      `${origin}/api/weather/stats?days=400`,
      `${origin}/api/weather/stats?days=abc`,
      `${origin}/api/weather/stats?period=invalid`,
      `${origin}/api/weather/records?period=invalid`,
      `${origin}/api/weather/records?period=daily&key=${"x".repeat(21)}`,
    ];

    for (const url of invalidRequests) {
      const res = await app.fetch(new Request(url), testEnv);
      expect(res.status, `Expected 422 for ${url}`).toBe(422);
    }
  });
});
