import { describe, expect, it } from "vitest";
import {
  extractBotUsername,
  sanitizeTelegramError,
  TelegramAPIError,
  TelegramChatUnavailableError,
  TelegramClient,
  validateBotUsername,
} from "../src/telegram/client";
import {
  escapeHtml,
  formatAlertNotification,
  formatCurrentWeather,
  formatRecords,
  formatScheduledReport,
  formatTodaySummary,
  formatValue,
  formatWelcome,
  formatWindDirection,
} from "../src/telegram/formatters";
import type {
  TodaySummaryPayload,
  WeatherPeriodRecordsPayload,
  WeatherResponsePayload,
} from "../src/types";

const TEST_TOKEN = "123456:SECRET_TOKEN";

describe("TelegramClient (parity with test_telegram_client.py)", () => {
  it("posts expected URLs and JSON payloads for all client methods", async () => {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      captured.push({ url, body });
      return Response.json({ ok: true, result: {} });
    };

    const client = new TelegramClient(TEST_TOKEN, mockFetch);
    const markup = {
      inline_keyboard: [[{ text: "OK", callback_data: "menu:main" }]],
    };
    const commands = [{ command: "tiempo", description: "Ver tiempo" }];

    await client.sendMessage(111, "<b>Hola</b>", markup);
    await client.editMessageText(111, 222, "Editado", markup, "HTML");
    await client.answerCallbackQuery("cb-1", "Hecho", true);
    await client.setWebhook(
      "https://meteo.example/api/telegram/webhook",
      "wh-secret",
    );
    await client.setMyCommands(commands);

    const base = `https://api.telegram.org/bot${TEST_TOKEN}`;
    expect(captured).toEqual([
      {
        url: `${base}/sendMessage`,
        body: {
          chat_id: 111,
          text: "<b>Hola</b>",
          parse_mode: "HTML",
          reply_markup: markup,
        },
      },
      {
        url: `${base}/editMessageText`,
        body: {
          chat_id: 111,
          message_id: 222,
          text: "Editado",
          parse_mode: "HTML",
          reply_markup: markup,
        },
      },
      {
        url: `${base}/answerCallbackQuery`,
        body: {
          callback_query_id: "cb-1",
          show_alert: true,
          text: "Hecho",
        },
      },
      {
        url: `${base}/setWebhook`,
        body: {
          url: "https://meteo.example/api/telegram/webhook",
          secret_token: "wh-secret",
        },
      },
      {
        url: `${base}/setMyCommands`,
        body: { commands },
      },
    ]);
    expect(client.toString()).toBe("<TelegramClient>");
  });

  it("omits optional reply_markup and answerCallbackQuery text when null/undefined", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      captured.push(
        JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      );
      return Response.json({ ok: true, result: {} });
    };

    const client = new TelegramClient(TEST_TOKEN, mockFetch);
    await client.sendMessage(111, "Hola");
    await client.editMessageText(111, 5, "Sin teclado", null);
    await client.answerCallbackQuery("cb-2");

    expect(captured[0]).not.toHaveProperty("reply_markup");
    expect(captured[1]).not.toHaveProperty("reply_markup");
    expect(captured[2]).toEqual({
      callback_query_id: "cb-2",
      show_alert: false,
    });
  });

  it.each([
    [403, "Forbidden: bot was blocked by the user"],
    [400, "Bad Request: chat not found"],
    [400, "Bad Request: USER IS DEACTIVATED"],
    [400, "Bad Request: bot was blocked by the user"],
  ])(
    "raises TelegramChatUnavailableError for HTTP %i (%s)",
    async (status, description) => {
      const mockFetch: typeof fetch = async () =>
        Response.json({ ok: false, description }, { status });

      const client = new TelegramClient(TEST_TOKEN, mockFetch);
      await expect(client.sendMessage(111, "Hola")).rejects.toBeInstanceOf(
        TelegramChatUnavailableError,
      );
    },
  );

  it("raises generic TelegramAPIError (not Unavailable) on non-availability 400", async () => {
    const mockFetch: typeof fetch = async () =>
      Response.json(
        { ok: false, description: "Bad Request: message is not modified" },
        { status: 400 },
      );

    const client = new TelegramClient(TEST_TOKEN, mockFetch);
    try {
      await client.editMessageText(111, 1, "Igual");
      expect.unreachable("Expected TelegramAPIError to be thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(TelegramAPIError);
      expect(err).not.toBeInstanceOf(TelegramChatUnavailableError);
    }
  });

  it("redacts token on network errors and never leaks credentials", async () => {
    const mockFetch: typeof fetch = async () => {
      const err = new TypeError(
        `Connection failed to https://api.telegram.org/bot${TEST_TOKEN}/sendMessage`,
      );
      throw err;
    };

    const client = new TelegramClient(TEST_TOKEN, mockFetch);
    try {
      await client.sendMessage(111, "Hola");
      expect.unreachable("Expected TelegramAPIError to be thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(TelegramAPIError);
      const errText = (err as Error).message;
      expect(errText).not.toContain(TEST_TOKEN);
      expect(errText).not.toContain("SECRET_TOKEN");
      expect(errText).toContain("TypeError");
    }
  });

  it("redacts raw and URL-encoded bot tokens in JSON error descriptions", async () => {
    const encodedToken = encodeURIComponent(TEST_TOKEN);
    const mockFetch: typeof fetch = async () =>
      Response.json(
        {
          ok: false,
          description: `Upstream error for https://api.telegram.org/bot${TEST_TOKEN} and bot${encodedToken}`,
        },
        { status: 500 },
      );

    const client = new TelegramClient(TEST_TOKEN, mockFetch);
    try {
      await client.sendMessage(111, "Hola");
      expect.unreachable("Expected TelegramAPIError to be thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(TelegramAPIError);
      const msg = (err as Error).message;
      expect(msg).not.toContain(TEST_TOKEN);
      expect(msg).not.toContain(encodedToken);
      expect(msg).not.toContain("SECRET_TOKEN");
      expect(msg).toContain("[REDACTED]");
    }
  });

  it("strips token whitespace and posts empty object to /getMe", async () => {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    const expectedProfile = {
      ok: true,
      result: {
        id: 987654321,
        is_bot: true,
        first_name: "Estacion Meteo",
        username: "meteo_ws90_bot",
      },
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      captured.push({ url, body });
      return Response.json(expectedProfile);
    };

    const client = new TelegramClient(`  ${TEST_TOKEN}\n `, mockFetch);
    const profile = await client.getMe();

    expect(captured).toEqual([
      {
        url: `https://api.telegram.org/bot${TEST_TOKEN}/getMe`,
        body: {},
      },
    ]);
    expect(profile).toEqual(expectedProfile);
    expect(extractBotUsername(profile)).toBe("meteo_ws90_bot");
  });

  it("validates bot usernames and sanitizes error text", () => {
    expect(validateBotUsername("meteo_ws90_bot")).toBe("meteo_ws90_bot");
    expect(validateBotUsername("ab")).toBeNull();
    expect(validateBotUsername("bad/bot")).toBeNull();
    expect(validateBotUsername("bot\n")).toBeNull();
    expect(validateBotUsername("a".repeat(65))).toBeNull();
    expect(validateBotUsername(123)).toBeNull();

    expect(
      extractBotUsername({ ok: true, result: { username: "invalid-bot!" } }),
    ).toBeNull();

    const sanitized = sanitizeTelegramError(
      `Failed calling bot${TEST_TOKEN} (${encodeURIComponent(TEST_TOKEN)})`,
      ` ${TEST_TOKEN} `,
    );
    expect(sanitized).not.toContain(TEST_TOKEN);
    expect(sanitized).toContain("[REDACTED]");
  });
});

describe("Telegram formatters parity", () => {
  it("returns N/D for null and non-finite values", () => {
    for (const bad of [null, undefined, Number.NaN, Infinity, -Infinity]) {
      expect(formatValue(bad, "°C", 1)).toBe("N/D");
      expect(formatWindDirection(bad)).toBe("N/D");
    }
    expect(formatValue(-0, "°C", 1)).toBe("0.0 °C");
    expect(formatWindDirection(90)).toBe("E (90°)");
  });

  it("escapes HTML in welcome message and formats weather, summary, records, alerts, and schedules", () => {
    const welcome = formatWelcome("<script>alert('x')</script>");
    expect(welcome).toContain(
      "&lt;script&gt;alert(&#x27;x&#x27;)&lt;/script&gt;",
    );
    expect(welcome).not.toContain("<script>");

    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#x27;");

    const reading: WeatherResponsePayload = {
      time: "2026-12-02T11:00:00.000Z",
      temperature: 18.5,
      humidity: 60,
      pressure: 1015.0,
      wind_speed: 12.0,
      wind_direction: 90,
      wind_gust: 20.0,
      rain: 0.0,
      uv_index: 2.5,
      illuminance: 25000,
    };

    const currentHtml = formatCurrentWeather(reading, "Europe/Madrid");
    expect(currentHtml).toContain("02/12/2026 12:00");
    expect(currentHtml).toContain("18.5 °C");
    expect(currentHtml).toContain("E (90°)");

    expect(formatCurrentWeather(null, "Europe/Madrid")).toContain(
      "Sin datos disponibles",
    );

    const summary: TodaySummaryPayload = {
      current: reading,
      daily: {
        period_type: "daily",
        period_key: "2026-12-02",
        records: {
          temperature_max: {
            value: 19.2,
            recorded_at: "2026-12-02T11:00:00.000Z",
          },
        },
        available_keys: ["2026-12-02"],
      },
    };
    const todayHtml = formatTodaySummary(summary, "Europe/Madrid");
    expect(todayHtml).toContain("Resumen de hoy (2026-12-02)");
    expect(todayHtml).toContain("19.2 °C");

    const weekly: WeatherPeriodRecordsPayload = {
      period_type: "weekly",
      period_key: "2026-W49",
      records: {
        wind_gust_max: {
          value: 45.0,
          recorded_at: "2026-12-02T11:00:00.000Z",
        },
      },
      available_keys: ["2026-W49"],
    };
    const recHtml = formatRecords(weekly, "Europe/Madrid");
    expect(recHtml).toContain("Esta semana (2026-W49)");
    expect(recHtml).toContain("45.0 km/h");
    expect(recHtml).toContain("02/12 12:00");

    const alertHtml = formatAlertNotification(
      "temperature",
      "gte",
      30.0,
      32.4,
      Date.UTC(2026, 11, 2, 14, 0, 0),
      "Europe/Madrid",
    );
    expect(alertHtml).toContain("32.4 °C");
    expect(alertHtml).toContain("30.0 °C");

    const schedHtml = formatScheduledReport(reading, summary, "Europe/Madrid");
    expect(schedHtml).toContain("Aviso meteorológico programado");
    expect(schedHtml).toContain("18.5 °C");
  });
});
