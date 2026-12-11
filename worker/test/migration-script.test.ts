import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TIMEZONE,
  MAX_VALUES_PER_STATEMENT,
  WRITE_MULTIPLIERS,
  computePeriodKeys,
  convertPostgresExportToD1Batches,
  getLocalDayStartUtcMs,
  getUtcHourBucketMs,
  normalizeNotifyTime,
  parseCsv,
  parsePostgresBoolean,
  parsePostgresTimestampMs,
} from "../scripts/migrate-postgres-to-d1.mjs";
import {
  BOT_COMMANDS,
  redactTelegramToken,
  registerTelegramBot,
} from "../scripts/register-telegram-webhook.mjs";

async function clearAllTables(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM telegram_schedules"),
    env.DB.prepare("DELETE FROM telegram_alerts"),
    env.DB.prepare("DELETE FROM telegram_users"),
    env.DB.prepare("DELETE FROM weather_records"),
    env.DB.prepare("DELETE FROM daily_weather_stats"),
    env.DB.prepare("DELETE FROM hourly_weather_stats"),
    env.DB.prepare("DELETE FROM weather_data"),
  ]);
}

async function executeBatchesAgainstD1(
  batches: Array<{ sql: string }>,
): Promise<number> {
  let executedStatements = 0;
  for (const batch of batches) {
    const lines = batch.sql
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    for (const sql of lines) {
      await env.DB.prepare(sql).run();
      executedStatements += 1;
    }
  }
  return executedStatements;
}

describe("CSV, timestamp, boolean & DST parsing helpers", () => {
  it("parses PostgreSQL CSV exports with NULL/\\N, booleans, and quoted JSON strings containing commas", () => {
    const csv = [
      'chat_id,username,first_name,is_active,chat_state,chat_state_data,state_updated_at,created_at,updated_at',
      '1001,victor,Víctor,t,awaiting_threshold,"{""metric"":""temperature"",""notes"":""a, b, c""}",2026-11-25 23:15:00+00,2026-11-01 10:00:00+00,NULL',
      '1002,\\N,"",f,,NULL,,2026-11-02 12:30:00.123456+01,2026-11-02T12:00:00Z',
    ].join("\r\n");

    const rows = parseCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      chat_id: "1001",
      username: "victor",
      first_name: "Víctor",
      is_active: "t",
      chat_state: "awaiting_threshold",
      chat_state_data: '{"metric":"temperature","notes":"a, b, c"}',
      state_updated_at: "2026-11-25 23:15:00+00",
      created_at: "2026-11-01 10:00:00+00",
      updated_at: null,
    });
    expect(rows[1]).toEqual({
      chat_id: "1002",
      username: null,
      first_name: "",
      is_active: "f",
      chat_state: null,
      chat_state_data: null,
      state_updated_at: null,
      created_at: "2026-11-02 12:30:00.123456+01",
      updated_at: "2026-11-02T12:00:00Z",
    });

    expect(parsePostgresBoolean(rows[0].is_active)).toBe(1);
    expect(parsePostgresBoolean(rows[1].is_active)).toBe(0);
    expect(parsePostgresTimestampMs(rows[0].state_updated_at!)).toBe(
      Date.UTC(2026, 10, 25, 23, 15, 0),
    );
    expect(parsePostgresTimestampMs(rows[1].created_at!)).toBe(
      Date.UTC(2026, 10, 2, 11, 30, 0, 123),
    );
    expect(normalizeNotifyTime("8:05")).toBe("08:05:00");
    expect(normalizeNotifyTime("07:30:00.000000+01")).toBe("07:30:00");
  });

  it("handles Europe/Madrid 23-hour spring (2026-03-29) and 25-hour autumn (2026-10-25) DST transitions", () => {
    // 2026-03-29: 00:00 CET = 2026-03-28T23:00:00Z, ends at 2026-03-29T22:00:00Z (23h later)
    const springStartExpected = Date.UTC(2026, 2, 28, 23, 0, 0);
    const springBeforeJump = parsePostgresTimestampMs("2026-03-29 00:30:00+00");
    const springAfterJump = parsePostgresTimestampMs("2026-03-29 01:30:00+00");
    const springLate = parsePostgresTimestampMs("2026-03-29 21:45:00+00");
    const springNextDay = parsePostgresTimestampMs("2026-03-29 22:05:00+00");

    expect(getLocalDayStartUtcMs(springBeforeJump, DEFAULT_TIMEZONE)).toBe(springStartExpected);
    expect(getLocalDayStartUtcMs(springAfterJump, DEFAULT_TIMEZONE)).toBe(springStartExpected);
    expect(getLocalDayStartUtcMs(springLate, DEFAULT_TIMEZONE)).toBe(springStartExpected);
    expect(getLocalDayStartUtcMs(springNextDay, DEFAULT_TIMEZONE)).toBe(
      Date.UTC(2026, 2, 29, 22, 0, 0),
    );
    expect(computePeriodKeys(springLate, DEFAULT_TIMEZONE).daily).toBe("2026-03-29");
    expect(computePeriodKeys(springNextDay, DEFAULT_TIMEZONE).daily).toBe("2026-03-30");

    // 2026-10-25: 00:00 CEST = 2026-10-24T22:00:00Z, ends at 2026-10-25T23:00:00Z (25h later)
    const autumnStartExpected = Date.UTC(2026, 9, 24, 22, 0, 0);
    const autumnBeforeJump = parsePostgresTimestampMs("2026-10-25 00:30:00+00");
    const autumnAfterJump = parsePostgresTimestampMs("2026-10-25 01:30:00+00");
    const autumnLate = parsePostgresTimestampMs("2026-10-25 22:45:00+00");
    const autumnNextDay = parsePostgresTimestampMs("2026-10-25 23:05:00+00");

    expect(getLocalDayStartUtcMs(autumnBeforeJump, DEFAULT_TIMEZONE)).toBe(autumnStartExpected);
    expect(getLocalDayStartUtcMs(autumnAfterJump, DEFAULT_TIMEZONE)).toBe(autumnStartExpected);
    expect(getLocalDayStartUtcMs(autumnLate, DEFAULT_TIMEZONE)).toBe(autumnStartExpected);
    expect(getLocalDayStartUtcMs(autumnNextDay, DEFAULT_TIMEZONE)).toBe(
      Date.UTC(2026, 9, 25, 23, 0, 0),
    );
    expect(computePeriodKeys(autumnLate, DEFAULT_TIMEZONE).daily).toBe("2026-10-25");
    expect(computePeriodKeys(autumnNextDay, DEFAULT_TIMEZONE).daily).toBe("2026-10-26");
  });
});

describe("Batch splitting & SQL statement limits", () => {
  it("splits batches strictly below maxWritesPerBatch and caps values per INSERT under 100", () => {
    const weatherData = [];
    const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);
    for (let i = 0; i < 30; i++) {
      weatherData.push({
        time: baseMs + i * 300_000,
        temperature: 20 + i * 0.1,
        humidity: 50,
        pressure: 1013,
        wind_speed: 5,
        wind_direction: 180,
        wind_gust: 8,
        rain: 0,
        uv_index: 2,
        illuminance: 1000,
      });
    }

    const telegramUsers = [
      {
        chat_id: 42,
        username: "tester",
        first_name: "Tester",
        is_active: true,
        created_at: "2026-06-01T00:00:00Z",
      },
    ];
    const telegramAlerts = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      chat_id: 42,
      metric: "temperature",
      operator: "gte",
      threshold: 30 + i,
      enabled: true,
      is_triggered: false,
      cooldown_minutes: 60,
      created_at: "2026-06-01T00:00:00Z",
    }));
    const telegramSchedules = Array.from({ length: 5 }, (_, i) => ({
      id: i + 1,
      chat_id: 42,
      notify_time: `0${i + 1}:00`,
      days_mode: "daily",
      enabled: true,
      created_at: "2026-06-01T00:00:00Z",
    }));

    const maxWritesPerBatch = 25;
    const result = convertPostgresExportToD1Batches(
      {
        weatherData,
        telegramUsers,
        telegramAlerts,
        telegramSchedules,
      },
      { maxWritesPerBatch },
    );

    expect(result.batches.length).toBeGreaterThan(3);

    const expectedTotalWrites =
      result.counts.telegram_users * WRITE_MULTIPLIERS.telegram_users +
      result.counts.telegram_alerts * WRITE_MULTIPLIERS.telegram_alerts +
      result.counts.telegram_schedules * WRITE_MULTIPLIERS.telegram_schedules +
      result.counts.weather_data * WRITE_MULTIPLIERS.weather_data +
      result.counts.hourly_weather_stats * WRITE_MULTIPLIERS.hourly_weather_stats +
      result.counts.daily_weather_stats * WRITE_MULTIPLIERS.daily_weather_stats +
      result.counts.weather_records * WRITE_MULTIPLIERS.weather_records;

    expect(result.totalEstimatedWrites).toBe(expectedTotalWrites);

    for (const batch of result.batches) {
      expect(batch.estimatedWrites).toBeLessThan(maxWritesPerBatch);

      const statements = batch.sql
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      expect(statements).toHaveLength(batch.statementCount);

      for (const sql of statements) {
        const colMatch = /\(([^)]+)\)\s+VALUES\s+/i.exec(sql);
        expect(colMatch).not.toBeNull();
        const columnCount = colMatch![1].split(",").length;
        const tupleCount = (sql.match(/\),\s*\(/g)?.length ?? 0) + 1;
        expect(columnCount * tupleCount).toBeLessThanOrEqual(MAX_VALUES_PER_STATEMENT);
        expect(columnCount * tupleCount).toBeLessThan(100);
      }
    }
  });
});

describe("End-to-end execution against real D1 (0001_init.sql)", () => {
  beforeEach(async () => {
    await clearAllTables();
  });

  it("executes all generated SQL batches against D1, verifies idempotency, and reads back every table", async () => {
    const usersCsv = [
      "chat_id,username,first_name,is_active,chat_state,chat_state_data,state_updated_at,created_at,updated_at",
      '9001,ana,"Ana\nGarcía",t,creating_alert,"{""metric"":""temperature"",""note"":""line1\\nline2, comma""}",2026-03-29 01:00:00+00,2026-03-01 08:00:00+00,2026-03-29 01:00:00+00',
      "9002,NULL,Luis,f,,NULL,,2026-03-02 09:00:00+00,",
    ].join("\n");

    const alertsCsv = [
      "id,chat_id,metric,operator,threshold,enabled,is_triggered,cooldown_minutes,last_triggered_at,created_at,updated_at",
      "11,9001,temperature,gte,32.5,t,f,60,,2026-03-10 10:00:00+00,2026-03-10 10:00:00+00",
      "12,9001,wind_speed,gte,50,f,t,120,2026-03-20 14:15:00+00,2026-03-10 10:05:00+00,2026-03-20 14:15:00+00",
    ].join("\n");

    const schedulesCsv = [
      "id,chat_id,notify_time,days_mode,enabled,last_sent_date,created_at,updated_at",
      "21,9001,8:05,weekdays,t,2026-03-27,2026-03-10 10:10:00+00,2026-03-27 08:05:00+00",
    ].join("\n");

    // Readings across spring-forward DST (2026-03-29) and autumn-back DST (2026-10-25)
    const weatherCsv = [
      "time,temperature,humidity,pressure,wind_speed,wind_direction,wind_gust,rain,uv_index,illuminance",
      "2026-03-29 00:30:00+00,12.0,80,1015.2,5.0,90,9.0,0.4,0,0",
      "2026-03-29 01:30:00+00,18.5,60,1014.8,11.0,180,19.5,1.2,1,500",
      "2026-10-25 00:30:00+00,15.0,70,1012.0,6.0,270,10.0,0.0,0,0",
      "2026-10-25 22:30:00+00,10.5,85,1016.0,4.0,360,7.5,NULL,0,0",
    ].join("\n");

    const weatherRecordsJson = [
      {
        period_type: "daily",
        period_key: "2026-03-29",
        metric: "rain",
        stat_type: "sum",
        value: 1.6,
        recorded_at: "2026-03-29 01:30:00+00",
        updated_at: "2026-03-29 01:30:00+00",
      },
      {
        period_type: "all_time",
        period_key: "all",
        metric: "temperature",
        stat_type: "max",
        value: 17.0,
        recorded_at: "2026-03-29 01:00:00+00",
      },
    ];

    const converted = convertPostgresExportToD1Batches({
      telegramUsers: parseCsv(usersCsv),
      telegramAlerts: parseCsv(alertsCsv),
      telegramSchedules: parseCsv(schedulesCsv),
      weatherData: parseCsv(weatherCsv),
      weatherRecords: weatherRecordsJson,
    });

    expect(converted.batches.length).toBeGreaterThanOrEqual(1);

    // Execute every generated statement against real D1
    const firstPassCount = await executeBatchesAgainstD1(converted.batches);
    expect(firstPassCount).toBeGreaterThan(0);

    // Re-run all batches to verify idempotency and confirm ON DELETE CASCADE did not wipe children
    await executeBatchesAgainstD1(converted.batches);

    // 1. Verify weather_data
    const weatherRows = await env.DB.prepare(
      "SELECT * FROM weather_data ORDER BY ts ASC",
    ).all();
    expect(weatherRows.results).toHaveLength(4);
    expect(weatherRows.results[0]).toMatchObject({
      ts: Date.UTC(2026, 2, 29, 0, 30, 0),
      temperature: 12.0,
      rain: 0.4,
    });
    expect(weatherRows.results[3]).toMatchObject({
      ts: Date.UTC(2026, 9, 25, 22, 30, 0),
      temperature: 10.5,
      rain: null,
    });

    // 2. Verify hourly_weather_stats (4 distinct UTC hours)
    const hourlyRows = await env.DB.prepare(
      "SELECT * FROM hourly_weather_stats ORDER BY bucket ASC",
    ).all();
    expect(hourlyRows.results).toHaveLength(4);
    expect(hourlyRows.results[1]).toMatchObject({
      bucket: getUtcHourBucketMs(Date.UTC(2026, 2, 29, 1, 30, 0)),
      temp_sum: 18.5,
      temp_n: 1,
      min_temp: 18.5,
      max_temp: 18.5,
      rain_sum: 1.2,
      rain_n: 1,
      sample_count: 1,
    });

    // 3. Verify daily_weather_stats (2 DST local days: 2026-03-29 and 2026-10-25)
    const dailyRows = await env.DB.prepare(
      "SELECT * FROM daily_weather_stats ORDER BY bucket ASC",
    ).all();
    expect(dailyRows.results).toHaveLength(2);
    expect(dailyRows.results[0]).toMatchObject({
      bucket: Date.UTC(2026, 2, 28, 23, 0, 0),
      temp_sum: 30.5,
      temp_n: 2,
      min_temp: 12.0,
      max_temp: 18.5,
      rain_sum: 1.6,
      rain_n: 2,
      max_wind_gust: 19.5,
      sample_count: 2,
    });
    expect(dailyRows.results[1]).toMatchObject({
      bucket: Date.UTC(2026, 9, 24, 22, 0, 0),
      temp_sum: 25.5,
      temp_n: 2,
      min_temp: 10.5,
      max_temp: 15.0,
      rain_sum: 0.0,
      rain_n: 1,
      sample_count: 2,
    });

    // 4. Verify weather_records (merged imported + backfilled without double-counting rain)
    const dailyRainRecord = await env.DB.prepare(
      "SELECT * FROM weather_records WHERE period_type = 'daily' AND period_key = '2026-03-29' AND metric = 'rain' AND stat_type = 'sum'",
    ).first<{ value: number }>();
    expect(dailyRainRecord?.value).toBeCloseTo(1.6, 6);

    const allTimeMaxTemp = await env.DB.prepare(
      "SELECT * FROM weather_records WHERE period_type = 'all_time' AND period_key = 'all' AND metric = 'temperature' AND stat_type = 'max'",
    ).first<{ value: number; recorded_at: number }>();
    expect(allTimeMaxTemp).toMatchObject({
      value: 18.5,
      recorded_at: Date.UTC(2026, 2, 29, 1, 30, 0),
    });

    // 5. Verify telegram_users
    const usersRows = await env.DB.prepare(
      "SELECT * FROM telegram_users ORDER BY chat_id ASC",
    ).all();
    expect(usersRows.results).toHaveLength(2);
    expect(usersRows.results[0]).toMatchObject({
      chat_id: 9001,
      username: "ana",
      first_name: "Ana\nGarcía",
      is_active: 1,
      chat_state: "creating_alert",
      chat_state_data: JSON.stringify({
        metric: "temperature",
        note: "line1\nline2, comma",
      }),
    });
    expect(usersRows.results[1]).toMatchObject({
      chat_id: 9002,
      username: null,
      first_name: "Luis",
      is_active: 0,
      chat_state: null,
    });

    // 6. Verify telegram_alerts
    const alertsRows = await env.DB.prepare(
      "SELECT * FROM telegram_alerts ORDER BY id ASC",
    ).all();
    expect(alertsRows.results).toHaveLength(2);
    expect(alertsRows.results[0]).toMatchObject({
      id: 11,
      chat_id: 9001,
      metric: "temperature",
      operator: "gte",
      threshold: 32.5,
      enabled: 1,
      is_triggered: 0,
      cooldown_minutes: 60,
    });
    expect(alertsRows.results[1]).toMatchObject({
      id: 12,
      chat_id: 9001,
      enabled: 0,
      is_triggered: 1,
      cooldown_minutes: 120,
      last_triggered_at: Date.UTC(2026, 2, 20, 14, 15, 0),
    });

    // 7. Verify telegram_schedules
    const schedulesRows = await env.DB.prepare(
      "SELECT * FROM telegram_schedules ORDER BY id ASC",
    ).all();
    expect(schedulesRows.results).toHaveLength(1);
    expect(schedulesRows.results[0]).toMatchObject({
      id: 21,
      chat_id: 9001,
      notify_time: "08:05:00",
      days_mode: "weekdays",
      enabled: 1,
      last_sent_date: "2026-03-27",
    });
  });
});

describe("registerTelegramBot", () => {
  it("exports the exact 8 Spanish BOT_COMMANDS and calls setMyCommands + setWebhook", async () => {
    expect(BOT_COMMANDS).toHaveLength(8);
    expect(BOT_COMMANDS.map((c) => c.command)).toEqual([
      "menu",
      "tiempo",
      "hoy",
      "records",
      "alertas",
      "avisos",
      "cancelar",
      "ayuda",
    ]);

    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const result = await registerTelegramBot({
      token: "123456:ABC-SecretToken+99",
      webhookUrl: "https://meteo.example.com/api/telegram/webhook",
      webhookSecret: "super-webhook-secret",
      fetchFn: mockFetch,
    });

    expect(result).toEqual({
      commandsCount: 8,
      commandsUpdated: true,
      webhookUpdated: true,
      webhookUrl: "https://meteo.example.com/api/telegram/webhook",
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://api.telegram.org/bot123456:ABC-SecretToken+99/setMyCommands");
    expect(calls[0].init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      commands: BOT_COMMANDS,
    });

    expect(calls[1].url).toBe("https://api.telegram.org/bot123456:ABC-SecretToken+99/setWebhook");
    expect(calls[1].init?.method).toBe("POST");
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({
      url: "https://meteo.example.com/api/telegram/webhook",
      secret_token: "super-webhook-secret",
      allowed_updates: ["message", "callback_query"],
    });
  });

  it("skips setWebhook when webhookUrl or webhookSecret is empty", async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };

    const result = await registerTelegramBot({
      token: "999999:XYZ",
      webhookUrl: "",
      webhookSecret: "",
      fetchFn: mockFetch,
    });

    expect(result.webhookUpdated).toBe(false);
    expect(result.webhookUrl).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/setMyCommands");
  });

  it("redacts raw and URL-encoded tokens on Telegram API errors and network failures", async () => {
    const rawToken = "123456:ABC+DEF/ghi=";
    const encodedToken = encodeURIComponent(rawToken);

    expect(
      redactTelegramToken(
        `https://api.telegram.org/bot${rawToken}/setWebhook and ${encodedToken}`,
        rawToken,
      ),
    ).toBe("https://api.telegram.org/bot[REDACTED]/setWebhook and [REDACTED]");

    const errorApiFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: false,
          description: `Unauthorized for bot ${rawToken} (${encodedToken})`,
        }),
        { status: 401 },
      );

    let apiErr: unknown;
    try {
      await registerTelegramBot({
        token: rawToken,
        webhookUrl: "https://meteo.example.com/api/telegram/webhook",
        webhookSecret: "sec",
        fetchFn: errorApiFetch,
      });
    } catch (err) {
      apiErr = err;
    }

    expect(apiErr).toBeInstanceOf(Error);
    expect((apiErr as Error).message).not.toContain(rawToken);
    expect((apiErr as Error).message).not.toContain(encodedToken);
    expect((apiErr as Error).message).toContain("[REDACTED]");

    const networkFailFetch: typeof fetch = async () => {
      throw new Error(`request to https://api.telegram.org/bot${rawToken}/setMyCommands (${encodedToken}) failed`);
    };

    let netErr: unknown;
    try {
      await registerTelegramBot({
        token: rawToken,
        fetchFn: networkFailFetch,
      });
    } catch (err) {
      netErr = err;
    }

    expect(netErr).toBeInstanceOf(Error);
    expect((netErr as Error).message).not.toContain(rawToken);
    expect((netErr as Error).message).not.toContain(encodedToken);
    expect((netErr as Error).message).toContain("[REDACTED]");
  });
});
