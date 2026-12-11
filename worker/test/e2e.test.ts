import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkerApp, runScheduledMaintenance } from "../src/index";
import { evaluateAlertsForReading } from "../src/telegram/alerts";
import type { TelegramClient } from "../src/telegram/client";
import type { Env, RateLimiter } from "../src/types";

const API_SECRET = "e2e-ingest-secret-key";
const WEBHOOK_SECRET = "e2e-telegram-webhook-secret";
const BOT_TOKEN = "999888777:AAFakeE2ETokenValue";

let originCounter = 0;
function nextOrigin(): string {
  originCounter += 1;
  return `https://e2e-${originCounter}.example.com`;
}

async function resetAllTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM telegram_alerts"),
    db.prepare("DELETE FROM telegram_schedules"),
    db.prepare("DELETE FROM telegram_users"),
    db.prepare("DELETE FROM weather_data"),
    db.prepare("DELETE FROM hourly_weather_stats"),
    db.prepare("DELETE FROM daily_weather_stats"),
    db.prepare("DELETE FROM weather_records"),
  ]);
}

function makeTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    API_SECRET_KEY: API_SECRET,
    APP_NAME: "Weather Station API",
    APP_VERSION: "1.0.0",
    TZ: "Europe/Madrid",
    ALLOWED_ORIGINS: "*",
    RETENTION_DAYS: "365",
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_BOT_USERNAME: "ws90_e2e_bot",
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_ALLOWED_CHAT_IDS: "",
    TELEGRAM_DRY_RUN: "false",
    ...overrides,
  };
}

function makeMockTelegramClient() {
  const sendMessage = vi.fn().mockResolvedValue({ ok: true });
  const editMessageText = vi.fn().mockResolvedValue({ ok: true });
  const answerCallbackQuery = vi.fn().mockResolvedValue({ ok: true });
  const getMe = vi.fn().mockResolvedValue({
    ok: true,
    result: { username: "ws90_e2e_bot" },
  });

  return {
    client: {
      sendMessage,
      editMessageText,
      answerCallbackQuery,
      getMe,
    } as unknown as TelegramClient,
    sendMessage,
    editMessageText,
    answerCallbackQuery,
    getMe,
  };
}

function assertSecurityHeaders(headers: Headers): void {
  expect(headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
  expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
  expect(headers.get("Strict-Transport-Security")).toBe(
    "max-age=31536000; includeSubDomains",
  );
}

describe("Worker end-to-end integration", () => {
  beforeEach(async () => {
    await resetAllTables(env.DB);
  });

  it("serves static frontend assets via SELF.fetch for / and /bot.html", async () => {
    const indexRes = await SELF.fetch("http://example.com/");
    expect(indexRes.status).toBe(200);
    const indexHtml = await indexRes.text();
    expect(indexHtml).toContain("Estación Meteorológica — Datos en Tiempo Real");

    const botRes = await SELF.fetch("http://example.com/bot.html");
    expect(botRes.status).toBe(200);
    const botHtml = await botRes.text();
    expect(botHtml).toContain("Bot de Telegram — Estación Meteorológica");
  });

  it("attaches security headers and dynamic CORS headers on /api/health and /api/weather/current", async () => {
    const app = createWorkerApp();
    const base = nextOrigin();

    const healthRes = await app.fetch(
      new Request(`${base}/api/health`, {
        headers: { Origin: "https://meteo.victorsantos.com.es" },
      }),
      makeTestEnv(),
    );
    expect(healthRes.status).toBe(200);
    assertSecurityHeaders(healthRes.headers);
    expect(healthRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(healthRes.headers.get("Access-Control-Allow-Credentials")).toBeNull();

    const customOriginEnv = makeTestEnv({
      ALLOWED_ORIGINS: "https://meteo.victorsantos.com.es, https://meteotest.victorsantos.com.es",
    });

    const preflightRes = await app.fetch(
      new Request(`${base}/api/weather/current`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://meteo.victorsantos.com.es",
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "Authorization",
        },
      }),
      customOriginEnv,
    );
    expect(preflightRes.status).toBe(204);
    assertSecurityHeaders(preflightRes.headers);
    expect(preflightRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://meteo.victorsantos.com.es",
    );
    expect(preflightRes.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(preflightRes.headers.get("Access-Control-Allow-Methods")).toBe(
      "GET,POST,OPTIONS",
    );

    const currentRes = await app.fetch(
      new Request(`${base}/api/weather/current`, {
        headers: { Origin: "https://meteotest.victorsantos.com.es" },
      }),
      customOriginEnv,
    );
    expect(currentRes.status).toBe(200);
    assertSecurityHeaders(currentRes.headers);
    expect(currentRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://meteotest.victorsantos.com.es",
    );
    expect(currentRes.headers.get("Access-Control-Allow-Credentials")).toBe("true");
  });

  it("serves OpenAPI 3.1 JSON spec at /api/openapi.json and Swagger UI at /api/docs", async () => {
    const app = createWorkerApp();
    const base = nextOrigin();
    const testEnv = makeTestEnv();

    const specRes = await app.fetch(
      new Request(`${base}/api/openapi.json`),
      testEnv,
    );
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as {
      openapi: string;
      info: { title: string; version: string; description: string };
      paths: Record<string, unknown>;
    };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info.title).toBe("Weather Station API");
    expect(spec.info.version).toBe("1.0.0");
    expect(spec.info.description).toContain("Ecowitt WS90");
    expect(Object.keys(spec.paths)).toEqual(
      expect.arrayContaining([
        "/api/health",
        "/api/weather/ingest",
        "/api/weather/current",
        "/api/weather/history",
        "/api/weather/stats",
        "/api/weather/records",
        "/api/weather/records/summary",
        "/api/telegram/info",
        "/api/telegram/webhook",
      ]),
    );

    const docsRes = await app.fetch(new Request(`${base}/api/docs`), testEnv);
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers.get("content-type")).toContain("text/html");
    const docsHtml = await docsRes.text();
    expect(docsHtml).toContain("SwaggerUI");
    expect(docsHtml).toContain("/api/openapi.json");
  });

  it("enforces rate limiting per route group with HTTP 429 while bypassing OPTIONS preflight", async () => {
    const blockedLimiter: RateLimiter = {
      limit: vi.fn().mockResolvedValue({ success: false }),
    };
    const allowedLimiter: RateLimiter = {
      limit: vi.fn().mockResolvedValue({ success: true }),
    };

    const app = createWorkerApp();
    const base = nextOrigin();

    // 1. Public API limiter blocks /api/weather/current
    const blockedApiRes = await app.fetch(
      new Request(`${base}/api/weather/current`, {
        headers: { "CF-Connecting-IP": "198.51.100.10" },
      }),
      makeTestEnv({
        API_LIMITER: blockedLimiter,
        INGEST_LIMITER: allowedLimiter,
      }),
    );
    expect(blockedApiRes.status).toBe(429);
    expect(await blockedApiRes.json()).toEqual({ detail: "Rate limit exceeded" });
    assertSecurityHeaders(blockedApiRes.headers);
    expect(blockedLimiter.limit).toHaveBeenCalledWith({ key: "198.51.100.10" });

    // 2. OPTIONS preflight skips rate limiter even when API_LIMITER returns false
    const preflightRes = await app.fetch(
      new Request(`${base}/api/weather/current`, {
        method: "OPTIONS",
        headers: { Origin: "https://meteo.victorsantos.com.es" },
      }),
      makeTestEnv({ API_LIMITER: blockedLimiter }),
    );
    expect(preflightRes.status).toBe(204);

    // 3. Ingest limiter blocks /api/weather/ingest independently from API_LIMITER
    const blockedIngestRes = await app.fetch(
      new Request(`${base}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_SECRET}`,
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.7, 10.0.0.1",
        },
        body: JSON.stringify({ temperature: 20.5 }),
      }),
      makeTestEnv({
        API_LIMITER: allowedLimiter,
        INGEST_LIMITER: blockedLimiter,
      }),
    );
    expect(blockedIngestRes.status).toBe(429);
    expect(await blockedIngestRes.json()).toEqual({ detail: "Rate limit exceeded" });
    expect(blockedLimiter.limit).toHaveBeenCalledWith({ key: "203.0.113.7" });

    // 4. Telegram limiter blocks /api/telegram/webhook independently
    const blockedTelegramRes = await app.fetch(
      new Request(`${base}/api/telegram/webhook`, {
        method: "POST",
        headers: {
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ update_id: 1 }),
      }),
      makeTestEnv({
        API_LIMITER: allowedLimiter,
        TELEGRAM_LIMITER: blockedLimiter,
      }),
    );
    expect(blockedTelegramRes.status).toBe(429);
    expect(await blockedTelegramRes.json()).toEqual({ detail: "Rate limit exceeded" });
  });

  it("executes full ingest -> alert -> query -> webhook -> scheduled summary -> retention lifecycle", async () => {
    // 2026-12-10 08:00:00 UTC => 09:00:00 Europe/Madrid (UTC+1)
    let currentNowMs = Date.UTC(2026, 11, 10, 8, 0, 0);
    const mockTelegram = makeMockTelegramClient();
    const chatId = 424242;

    const app = createWorkerApp({
      nowFn: () => currentNowMs,
      telegramClientFactory: () => mockTelegram.client,
      onAlertHook: async (hookEnv, data, recordedAtMs) => {
        await evaluateAlertsForReading(
          hookEnv,
          data,
          recordedAtMs,
          mockTelegram.client,
        );
      },
    });

    const base = nextOrigin();
    const testEnv = makeTestEnv({ RETENTION_DAYS: "365" });

    // Step 1: Register Telegram user via /start webhook
    const startWebhookRes = await app.fetch(
      new Request(`${base}/api/telegram/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 1001,
          message: {
            message_id: 1,
            chat: { id: chatId, type: "private" },
            from: { id: chatId, first_name: "Victor", username: "victor_e2e" },
            text: "/start",
          },
        }),
      }),
      testEnv,
    );
    expect(startWebhookRes.status).toBe(200);
    expect(await startWebhookRes.json()).toEqual({ ok: true });
    expect(mockTelegram.sendMessage).toHaveBeenCalledTimes(1);

    // Seed an active threshold alert (>= 30°C) and a daily schedule at 09:00:00 local time
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO telegram_alerts (
          chat_id, metric, operator, threshold, enabled, is_triggered, cooldown_minutes, created_at, updated_at
        ) VALUES (?1, 'temperature', 'gte', 30.0, 1, 0, 60, ?2, ?2)`,
      ).bind(chatId, currentNowMs),
      env.DB.prepare(
        `INSERT INTO telegram_schedules (
          chat_id, notify_time, days_mode, enabled, last_sent_date, created_at, updated_at
        ) VALUES (?1, '09:00:00', 'daily', 1, NULL, ?2, ?2)`,
      ).bind(chatId, currentNowMs),
    ]);

    // Seed an old raw weather row (> 365 days old relative to maintenance timestamp)
    const oldReadingMs = Date.UTC(2025, 10, 1, 12, 0, 0);
    await env.DB.prepare(
      "INSERT INTO weather_data (ts, temperature) VALUES (?1, ?2)",
    )
      .bind(oldReadingMs, 15.2)
      .run();

    // Step 2: Ingest a new reading breaching the 30°C alert threshold
    const ingestRes = await app.fetch(
      new Request(`${base}/api/weather/ingest`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${API_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          temperature: 32.4,
          humidity: 44.0,
          pressure: 1016.8,
          wind_speed: 14.5,
          wind_direction: 180,
          wind_gust: 26.0,
          rain: 1.4,
          uv_index: 6.2,
          illuminance: 64000,
        }),
      }),
      testEnv,
    );
    expect(ingestRes.status).toBe(200);
    expect(await ingestRes.json()).toEqual({
      status: "ok",
      message: "Data ingested successfully",
      timestamp: new Date(currentNowMs).toISOString(),
    });

    // Threshold alert should have fired and marked is_triggered = 1
    expect(mockTelegram.sendMessage).toHaveBeenCalledTimes(2);
    const alertMsg = mockTelegram.sendMessage.mock.calls[1][1] as string;
    expect(alertMsg).toContain("32.4");

    const alertState = await env.DB.prepare(
      "SELECT is_triggered FROM telegram_alerts WHERE chat_id = ?1",
    )
      .bind(chatId)
      .first<{ is_triggered: number }>();
    expect(alertState?.is_triggered).toBe(1);

    // Step 3: Query all public weather endpoints
    const currentRes = await app.fetch(
      new Request(`${base}/api/weather/current`),
      testEnv,
    );
    expect(currentRes.status).toBe(200);
    const currentJson = (await currentRes.json()) as {
      temperature: number;
      rain: number;
    };
    expect(currentJson.temperature).toBe(32.4);
    expect(currentJson.rain).toBe(1.4);

    const history1hRes = await app.fetch(
      new Request(`${base}/api/weather/history?range=1h`),
      testEnv,
    );
    expect(history1hRes.status).toBe(200);
    const history1hJson = (await history1hRes.json()) as Array<{
      temperature: number;
    }>;
    expect(history1hJson).toHaveLength(1);
    expect(history1hJson[0].temperature).toBe(32.4);

    const history30dRes = await app.fetch(
      new Request(`${base}/api/weather/history?range=30d`),
      testEnv,
    );
    expect(history30dRes.status).toBe(200);
    const history30dJson = (await history30dRes.json()) as Array<{
      temperature: number;
      wind_direction: number;
    }>;
    expect(history30dJson).toHaveLength(1);
    expect(history30dJson[0].temperature).toBe(32.4);
    expect(history30dJson[0].wind_direction).toBe(180);

    const hourlyStatsRes = await app.fetch(
      new Request(`${base}/api/weather/stats?period=hourly&days=1`),
      testEnv,
    );
    expect(hourlyStatsRes.status).toBe(200);
    const hourlyStatsJson = (await hourlyStatsRes.json()) as Array<{
      avg_temp: number;
      total_rain: number;
      sample_count: number;
    }>;
    expect(hourlyStatsJson).toHaveLength(1);
    expect(hourlyStatsJson[0].avg_temp).toBe(32.4);
    expect(hourlyStatsJson[0].total_rain).toBe(1.4);
    expect(hourlyStatsJson[0].sample_count).toBe(1);

    const dailyStatsRes = await app.fetch(
      new Request(`${base}/api/weather/stats?period=daily&days=1`),
      testEnv,
    );
    expect(dailyStatsRes.status).toBe(200);
    const dailyStatsJson = (await dailyStatsRes.json()) as Array<{
      max_temp: number;
      total_rain: number;
      sample_count: number;
    }>;
    expect(dailyStatsJson).toHaveLength(1);
    expect(dailyStatsJson[0].max_temp).toBe(32.4);
    expect(dailyStatsJson[0].total_rain).toBe(1.4);

    const recordsRes = await app.fetch(
      new Request(`${base}/api/weather/records/summary`),
      testEnv,
    );
    expect(recordsRes.status).toBe(200);
    const recordsJson = (await recordsRes.json()) as {
      timezone: string;
      daily: { records: Record<string, { value: number }> };
      all_time: { records: Record<string, { value: number }> };
    };
    expect(recordsJson.timezone).toBe("Europe/Madrid");
    expect(recordsJson.daily.records.temperature_max.value).toBe(32.4);
    expect(recordsJson.all_time.records.rain_sum.value).toBe(1.4);

    // Step 4: Query /tiempo via Telegram webhook
    const tiempoRes = await app.fetch(
      new Request(`${base}/api/telegram/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 1002,
          message: {
            message_id: 2,
            chat: { id: chatId, type: "private" },
            from: { id: chatId, first_name: "Victor", username: "victor_e2e" },
            text: "/tiempo",
          },
        }),
      }),
      testEnv,
    );
    expect(tiempoRes.status).toBe(200);
    expect(mockTelegram.sendMessage).toHaveBeenCalledTimes(3);
    const tiempoMsg = mockTelegram.sendMessage.mock.calls[2][1] as string;
    expect(tiempoMsg).toContain("32.4 °C");

    // Step 5: Scheduled maintenance at 09:02 local (08:02 UTC) dispatches due daily summary, skips retention
    const scheduleRunMs = Date.UTC(2026, 11, 10, 8, 2, 0);
    const scheduleResult = await runScheduledMaintenance(testEnv, scheduleRunMs, {
      telegramClient: mockTelegram.client,
    });
    expect(scheduleResult).toEqual({ claimedSchedules: 1, deletedRows: 0 });
    expect(mockTelegram.sendMessage).toHaveBeenCalledTimes(4);
    const summaryMsg = mockTelegram.sendMessage.mock.calls[3][1] as string;
    expect(summaryMsg).toContain("Resumen");

    // Step 6: Scheduled maintenance at 03:05 UTC next day deletes weather_data older than 365 days
    // while keeping recent weather_data and all weather_records intact
    const infoSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const retentionRunMs = Date.UTC(2026, 11, 11, 3, 5, 0);
    const retentionResult = await runScheduledMaintenance(
      testEnv,
      retentionRunMs,
      { telegramClient: mockTelegram.client },
    );
    expect(retentionResult).toEqual({ claimedSchedules: 0, deletedRows: 1 });
    expect(infoSpy).toHaveBeenCalledTimes(1);
    infoSpy.mockRestore();

    const remainingRows = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM weather_data",
    ).first<{ cnt: number }>();
    expect(remainingRows?.cnt).toBe(1);

    const remainingRecords = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM weather_records",
    ).first<{ cnt: number }>();
    expect(remainingRecords?.cnt).toBeGreaterThan(0);
  });

  it("logs sanitized structured JSON and returns 500 without leaking secrets on uncaught errors", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = createWorkerApp();
    const base = nextOrigin();

    const brokenDb = {
      prepare: () => {
        throw new Error(
          `D1 failure with token=${BOT_TOKEN} and key=${API_SECRET}`,
        );
      },
    } as unknown as D1Database;

    const res = await app.fetch(
      new Request(`${base}/api/weather/current`),
      makeTestEnv({ DB: brokenDb }),
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ detail: "Internal server error" });
    assertSecurityHeaders(res.headers);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    const loggedPayload = JSON.parse(String(errorSpy.mock.calls[0][0])) as {
      event: string;
      error: string;
    };
    expect(loggedPayload.event).toBe("unhandled_worker_error");
    expect(loggedPayload.error).not.toContain(BOT_TOKEN);
    expect(loggedPayload.error).not.toContain(API_SECRET);
    expect(loggedPayload.error).toContain("[REDACTED]");

    errorSpy.mockRestore();
  });

  it("returns 404 for unknown /api/* routes and delegates non-API routes to ASSETS when present", async () => {
    const app = createWorkerApp();
    const base = nextOrigin();

    const apiMissingRes = await app.fetch(
      new Request(`${base}/api/does-not-exist`),
      makeTestEnv(),
    );
    expect(apiMissingRes.status).toBe(404);
    expect(await apiMissingRes.json()).toEqual({ detail: "Not Found" });
    assertSecurityHeaders(apiMissingRes.headers);

    const assetsFetch = vi
      .fn()
      .mockResolvedValue(new Response("static asset body", { status: 200 }));
    const nonApiRes = await app.fetch(
      new Request(`${base}/historicos.html`),
      makeTestEnv({ ASSETS: { fetch: assetsFetch } as unknown as Fetcher }),
    );
    expect(nonApiRes.status).toBe(200);
    expect(await nonApiRes.text()).toBe("static asset body");
    expect(assetsFetch).toHaveBeenCalledTimes(1);
  });
});
