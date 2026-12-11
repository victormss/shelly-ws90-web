import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTelegramRouter, MAX_WEBHOOK_BODY_BYTES } from "../src/routes/telegram";
import { MAX_ALERTS_PER_USER } from "../src/telegram/alerts";
import {
  TelegramAPIError,
  TelegramChatUnavailableError,
  TelegramClient,
} from "../src/telegram/client";
import {
  BOT_COMMANDS,
  handleTelegramUpdate,
  parsePositiveInt,
  STATE_TTL_MINUTES,
} from "../src/telegram/handlers";
import { MAX_SCHEDULES_PER_USER } from "../src/telegram/scheduler";
import type { Env } from "../src/types";
import { purgeEdgeCachePaths } from "../src/utils/cache";

const TEST_ORIGIN = "https://meteo.test.local";

function makeTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret-xyz",
    TELEGRAM_ALLOWED_CHAT_IDS: "",
    TELEGRAM_BOT_USERNAME: "",
    TZ: "Europe/Madrid",
    ...overrides,
  };
}

function makeMockClient() {
  const sendMessage = vi.fn().mockResolvedValue({ ok: true });
  const editMessageText = vi.fn().mockResolvedValue({ ok: true });
  const answerCallbackQuery = vi.fn().mockResolvedValue({ ok: true });
  const getMe = vi.fn().mockResolvedValue({
    ok: true,
    result: { username: "meteo_ws90_bot" },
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

function messageUpdate(
  chatId: number,
  text: string,
  options: {
    chatType?: string;
    firstName?: string;
    username?: string;
  } = {},
): Record<string, unknown> {
  return {
    update_id: 100,
    message: {
      message_id: 1,
      chat: { id: chatId, type: options.chatType ?? "private" },
      from: {
        id: chatId,
        first_name: options.firstName ?? "Victor",
        username: options.username ?? "victor",
      },
      text,
    },
  };
}

function callbackUpdate(
  chatId: number,
  data: string,
  options: {
    chatType?: string;
    messageId?: unknown;
    cbId?: string;
    fromId?: unknown;
  } = {},
): Record<string, unknown> {
  return {
    update_id: 101,
    callback_query: {
      id: options.cbId ?? "cb-123",
      from: {
        id: options.fromId !== undefined ? options.fromId : chatId,
        first_name: "Victor",
        username: "victor",
      },
      message: {
        message_id: options.messageId !== undefined ? options.messageId : 50,
        chat: { id: chatId, type: options.chatType ?? "private" },
      },
      data,
    },
  };
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM telegram_schedules"),
    env.DB.prepare("DELETE FROM telegram_alerts"),
    env.DB.prepare("DELETE FROM telegram_users"),
    env.DB.prepare("DELETE FROM weather_data"),
    env.DB.prepare("DELETE FROM weather_records"),
  ]);
  await purgeEdgeCachePaths(TEST_ORIGIN, ["/api/telegram/info"]);
});

describe("Telegram HTTP routes (/api/telegram/info & /api/telegram/webhook)", () => {
  it("POST /api/telegram/webhook returns 404 when disabled", async () => {
    const app = createTelegramRouter();
    const res = await app.request(
      `${TEST_ORIGIN}/api/telegram/webhook`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ update_id: 1 }),
      },
      makeTestEnv({ TELEGRAM_BOT_TOKEN: "" }),
    );
    expect(res.status).toBe(404);
  });

  it("POST /api/telegram/webhook returns 503 when webhook secret is missing or blank", async () => {
    const app = createTelegramRouter();
    const res = await app.request(
      `${TEST_ORIGIN}/api/telegram/webhook`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ update_id: 1 }),
      },
      makeTestEnv({ TELEGRAM_WEBHOOK_SECRET: "   " }),
    );
    expect(res.status).toBe(503);
  });

  it("POST /api/telegram/webhook returns 403 on missing or wrong secret", async () => {
    const app = createTelegramRouter();
    const testEnv = makeTestEnv();

    const missingRes = await app.request(
      `${TEST_ORIGIN}/api/telegram/webhook`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ update_id: 1 }),
      },
      testEnv,
    );
    expect(missingRes.status).toBe(403);

    const wrongRes = await app.request(
      `${TEST_ORIGIN}/api/telegram/webhook`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wrong-secret",
        },
        body: JSON.stringify({ update_id: 1 }),
      },
      testEnv,
    );
    expect(wrongRes.status).toBe(403);
  });

  it("POST /api/telegram/webhook returns 400 on malformed JSON or non-object JSON", async () => {
    const app = createTelegramRouter();
    const testEnv = makeTestEnv();

    for (const rawBody of ["{not-valid-json", "[1, 2, 3]", '"hello"', "null"]) {
      const res = await app.request(
        `${TEST_ORIGIN}/api/telegram/webhook`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": testEnv.TELEGRAM_WEBHOOK_SECRET!,
          },
          body: rawBody,
        },
        testEnv,
      );
      expect(res.status).toBe(400);
    }
  });

  it("POST /api/telegram/webhook returns 413 when body exceeds 64 KB", async () => {
    const app = createTelegramRouter();
    const testEnv = makeTestEnv();
    const oversizedBody = JSON.stringify({
      update_id: 1,
      pad: "a".repeat(MAX_WEBHOOK_BODY_BYTES + 100),
    });

    const res = await app.request(
      `${TEST_ORIGIN}/api/telegram/webhook`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": testEnv.TELEGRAM_WEBHOOK_SECRET!,
        },
        body: oversizedBody,
      },
      testEnv,
    );
    expect(res.status).toBe(413);
  });

  it("POST /api/telegram/webhook dispatches update via executionCtx.waitUntil and returns 200 ok", async () => {
    const mock = makeMockClient();
    const app = createTelegramRouter({
      clientFactory: () => mock.client,
      nowFn: () => Date.UTC(2026, 11, 2, 12, 0, 0),
    });
    const testEnv = makeTestEnv();
    const waitUntilPromises: Array<Promise<unknown>> = [];
    const execCtx = {
      waitUntil: (promise: Promise<unknown>) => {
        waitUntilPromises.push(promise);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const res = await app.request(
      `${TEST_ORIGIN}/api/telegram/webhook`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": testEnv.TELEGRAM_WEBHOOK_SECRET!,
        },
        body: JSON.stringify(messageUpdate(1001, "/start")),
      },
      testEnv,
      execCtx,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(waitUntilPromises).toHaveLength(1);
    await Promise.all(waitUntilPromises);

    expect(mock.sendMessage).toHaveBeenCalledTimes(1);
    expect(mock.sendMessage.mock.calls[0][0]).toBe(1001);
    expect(String(mock.sendMessage.mock.calls[0][1])).toContain("Ecowitt WS90");
  });

  it("GET /api/telegram/info returns disabled metadata when Telegram is off", async () => {
    const app = createTelegramRouter();
    const res = await app.request(
      `${TEST_ORIGIN}/api/telegram/info`,
      { method: "GET" },
      makeTestEnv({ TELEGRAM_BOT_TOKEN: "" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: false,
      username: null,
      url: null,
    });
  });

  it("GET /api/telegram/info uses valid TELEGRAM_BOT_USERNAME without calling getMe or exposing secrets", async () => {
    const mock = makeMockClient();
    const app = createTelegramRouter({ clientFactory: () => mock.client });
    const testEnv = makeTestEnv({
      TELEGRAM_BOT_USERNAME: "meteo_ws90_bot",
      TELEGRAM_ALLOWED_CHAT_IDS: "1001,2002",
    });

    const res = await app.request(
      `${TEST_ORIGIN}/api/telegram/info`,
      { method: "GET" },
      testEnv,
    );
    expect(res.status).toBe(200);
    const rawBody = await res.text();
    expect(JSON.parse(rawBody)).toEqual({
      enabled: true,
      username: "meteo_ws90_bot",
      url: "https://t.me/meteo_ws90_bot",
    });
    expect(mock.getMe).not.toHaveBeenCalled();
    expect(rawBody).not.toContain(testEnv.TELEGRAM_BOT_TOKEN!);
    expect(rawBody).not.toContain(testEnv.TELEGRAM_WEBHOOK_SECRET!);
    expect(rawBody).not.toContain("1001");
    expect(rawBody).not.toContain("2002");
  });

  it("GET /api/telegram/info ignores invalid TELEGRAM_BOT_USERNAME and falls back to getMe with edge caching", async () => {
    const mock = makeMockClient();
    mock.getMe.mockResolvedValue({
      ok: true,
      result: { username: "meteo_lazy_bot" },
    });
    const app = createTelegramRouter({ clientFactory: () => mock.client });

    for (const badUsername of ["ab", "bad/bot", "bot\n", "a".repeat(65)]) {
      await purgeEdgeCachePaths(TEST_ORIGIN, ["/api/telegram/info"]);
      mock.getMe.mockClear();

      const res = await app.request(
        `${TEST_ORIGIN}/api/telegram/info`,
        { method: "GET" },
        makeTestEnv({ TELEGRAM_BOT_USERNAME: badUsername }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        enabled: true,
        username: "meteo_lazy_bot",
        url: "https://t.me/meteo_lazy_bot",
      });
      expect(mock.getMe).toHaveBeenCalledTimes(1);
    }

    // Second request with same URL hits the 300s edge cache without invoking getMe again
    const cachedRes = await app.request(
      `${TEST_ORIGIN}/api/telegram/info`,
      { method: "GET" },
      makeTestEnv({ TELEGRAM_BOT_USERNAME: "" }),
    );
    expect(cachedRes.status).toBe(200);
    expect(await cachedRes.json()).toEqual({
      enabled: true,
      username: "meteo_lazy_bot",
      url: "https://t.me/meteo_lazy_bot",
    });
    expect(mock.getMe).toHaveBeenCalledTimes(1);
  });

  it("GET /api/telegram/info returns null username safely on getMe error without caching the failure", async () => {
    const mock = makeMockClient();
    mock.getMe
      .mockRejectedValueOnce(
        new TelegramAPIError("Telegram API error on getMe (502): Bad Gateway"),
      )
      .mockResolvedValueOnce({
        ok: true,
        result: { username: "meteo_recovered_bot" },
      });

    const app = createTelegramRouter({ clientFactory: () => mock.client });
    const testEnv = makeTestEnv({ TELEGRAM_BOT_USERNAME: "" });

    const first = await app.request(
      `${TEST_ORIGIN}/api/telegram/info`,
      { method: "GET" },
      testEnv,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      enabled: true,
      username: null,
      url: null,
    });

    // Failure was NOT cached, so subsequent call retries getMe and succeeds
    const second = await app.request(
      `${TEST_ORIGIN}/api/telegram/info`,
      { method: "GET" },
      testEnv,
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      enabled: true,
      username: "meteo_recovered_bot",
      url: "https://t.me/meteo_recovered_bot",
    });
    expect(mock.getMe).toHaveBeenCalledTimes(2);
  });
});

describe("Telegram handlers, commands, wizards, and D1 persistence", () => {
  it("exposes all 8 Spanish BOT_COMMANDS and validates positive ASCII integer IDs", () => {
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

    expect(parsePositiveInt("1")).toBe(1);
    expect(parsePositiveInt(String(Number.MAX_SAFE_INTEGER))).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    for (const invalid of [
      "0",
      "-5",
      "+1",
      " 1 ",
      "9007199254740992",
      "9223372036854775808",
      "١٢٣",
      "abc",
      "",
    ]) {
      expect(parsePositiveInt(invalid)).toBeNull();
    }
  });

  it("ignores non-private chats and invalid/mismatched callback senders with zero DB writes", async () => {
    const mock = makeMockClient();
    const testEnv = makeTestEnv();

    for (const chatType of ["group", "supergroup", "channel"]) {
      await handleTelegramUpdate(
        testEnv,
        messageUpdate(-100, "/start", { chatType }),
        mock.client,
      );
      await handleTelegramUpdate(
        testEnv,
        callbackUpdate(-100, "wx:now", { chatType }),
        mock.client,
      );
    }

    await handleTelegramUpdate(
      testEnv,
      callbackUpdate(1001, "wx:now", { messageId: true }),
      mock.client,
    );
    await handleTelegramUpdate(
      testEnv,
      callbackUpdate(1001, "wx:now", { fromId: true }),
      mock.client,
    );
    await handleTelegramUpdate(
      testEnv,
      callbackUpdate(1001, "wx:now", { fromId: 2002 }),
      mock.client,
    );

    expect(mock.sendMessage).not.toHaveBeenCalled();
    expect(mock.editMessageText).not.toHaveBeenCalled();
    expect(mock.answerCallbackQuery).not.toHaveBeenCalled();

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM telegram_users",
    ).first<{ cnt: number }>();
    expect(count?.cnt).toBe(0);
  });

  it("enforces TELEGRAM_ALLOWED_CHAT_IDS with zero DB writes for unauthorized users and escapes HTML for allowed users", async () => {
    const mock = makeMockClient();
    const testEnv = makeTestEnv({ TELEGRAM_ALLOWED_CHAT_IDS: "1001" });

    await handleTelegramUpdate(
      testEnv,
      messageUpdate(9999, "/start"),
      mock.client,
    );
    await handleTelegramUpdate(
      testEnv,
      callbackUpdate(9999, "wx:now"),
      mock.client,
    );

    expect(mock.sendMessage).toHaveBeenCalledTimes(1);
    expect(String(mock.sendMessage.mock.calls[0][1])).toContain("restringido");
    expect(mock.answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(mock.answerCallbackQuery.mock.calls[0][2]).toBe(true);

    const beforeUsers = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM telegram_users",
    ).first<{ cnt: number }>();
    expect(beforeUsers?.cnt).toBe(0);

    await handleTelegramUpdate(
      testEnv,
      messageUpdate(1001, "/Start@meteo_ws90_bot", {
        firstName: "<script>alert(1)</script>",
      }),
      mock.client,
    );

    expect(mock.sendMessage).toHaveBeenCalledTimes(2);
    const welcomeText = String(mock.sendMessage.mock.calls[1][1]);
    expect(welcomeText).not.toContain("<script>");
    expect(welcomeText).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("handles slash commands and weather/records callbacks against D1", async () => {
    const ts = Date.UTC(2026, 11, 2, 11, 0, 0);
    await env.DB.prepare(
      `
      INSERT INTO weather_data (
        ts, temperature, humidity, pressure,
        wind_speed, wind_direction, wind_gust, rain, uv_index, illuminance
      ) VALUES (?1, 18.5, 60, 1015, 12.0, 90, 20.0, 0.0, 2.5, 25000)
    `,
    )
      .bind(ts)
      .run();

    await env.DB.batch([
      env.DB.prepare(
        `
        INSERT INTO weather_records (period_type, period_key, metric, stat_type, value, recorded_at, updated_at)
        VALUES ('daily', '2026-12-02', 'temperature', 'max', 19.2, ?1, ?1)
      `,
      ).bind(ts),
      env.DB.prepare(
        `
        INSERT INTO weather_records (period_type, period_key, metric, stat_type, value, recorded_at, updated_at)
        VALUES ('weekly', '2026-W49', 'wind_gust', 'max', 45.0, ?1, ?1)
      `,
      ).bind(ts),
    ]);

    const mock = makeMockClient();
    const testEnv = makeTestEnv();

    await handleTelegramUpdate(
      testEnv,
      messageUpdate(1001, "/tiempo"),
      mock.client,
      ts,
    );
    await handleTelegramUpdate(
      testEnv,
      messageUpdate(1001, "/hoy"),
      mock.client,
      ts,
    );
    await handleTelegramUpdate(
      testEnv,
      messageUpdate(1001, "/records"),
      mock.client,
      ts,
    );
    await handleTelegramUpdate(
      testEnv,
      messageUpdate(1001, "/menu"),
      mock.client,
      ts,
    );
    await handleTelegramUpdate(
      testEnv,
      messageUpdate(1001, "/cancelar"),
      mock.client,
      ts,
    );
    await handleTelegramUpdate(
      testEnv,
      messageUpdate(1001, "/desconocido"),
      mock.client,
      ts,
    );
    await handleTelegramUpdate(
      testEnv,
      messageUpdate(1001, "hola sin comando"),
      mock.client,
      ts,
    );

    expect(mock.sendMessage).toHaveBeenCalledTimes(7);
    expect(String(mock.sendMessage.mock.calls[0][1])).toContain("18.5 °C");
    expect(String(mock.sendMessage.mock.calls[1][1])).toContain("19.2 °C");
    expect(String(mock.sendMessage.mock.calls[2][1])).toContain("Hoy (2026-12-02)");
    expect(String(mock.sendMessage.mock.calls[3][1])).toContain("Menú principal");
    expect(String(mock.sendMessage.mock.calls[4][1])).toContain("Operación cancelada");
    expect(String(mock.sendMessage.mock.calls[5][1])).toContain("Comando no reconocido");
    expect(String(mock.sendMessage.mock.calls[6][1])).toContain("Usa el menú o los comandos");

    await handleTelegramUpdate(
      testEnv,
      callbackUpdate(1001, "wx:now"),
      mock.client,
      ts,
    );
    await handleTelegramUpdate(
      testEnv,
      callbackUpdate(1001, "wx:today"),
      mock.client,
      ts,
    );
    await handleTelegramUpdate(
      testEnv,
      callbackUpdate(1001, "rec:weekly"),
      mock.client,
      ts,
    );
    await handleTelegramUpdate(
      testEnv,
      callbackUpdate(1001, "rec:invalid"),
      mock.client,
      ts,
    );

    expect(mock.editMessageText).toHaveBeenCalledTimes(3);
    expect(String(mock.editMessageText.mock.calls[0][2])).toContain("18.5 °C");
    expect(String(mock.editMessageText.mock.calls[1][2])).toContain("Resumen de hoy");
    expect(String(mock.editMessageText.mock.calls[2][2])).toContain("Esta semana");
    expect(String(mock.editMessageText.mock.calls[2][2])).toContain("45.0 km/h");
    expect(mock.answerCallbackQuery.mock.calls[3][1]).toBe("Periodo no válido.");
  });

  it("supports alert preset wizard, custom decimal comma input, IDOR protection, and MAX_ALERTS_PER_USER cap", async () => {
    const mock = makeMockClient();
    const testEnv = makeTestEnv();
    const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);

    // Preset wizard
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "al:new"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "al:m:temperature"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "al:op:temperature:gte"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "al:set:temperature:gte:30"), mock.client, nowMs);

    expect(mock.answerCallbackQuery.mock.calls[3][1]).toContain("Alerta creada");
    expect(String(mock.editMessageText.mock.calls[3][2])).toContain("30.0 °C");

    // Custom threshold with invalid attempts + valid comma decimal
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "al:cust:temperature:gte"), mock.client, nowMs);
    for (const badVal of ["abc", "NaN", "999"]) {
      await handleTelegramUpdate(testEnv, messageUpdate(1001, badVal), mock.client, nowMs);
    }
    await handleTelegramUpdate(testEnv, messageUpdate(1001, "27,5"), mock.client, nowMs);

    expect(mock.sendMessage).toHaveBeenCalledTimes(4);
    expect(String(mock.sendMessage.mock.calls[0][1])).toContain("⚠️");
    expect(String(mock.sendMessage.mock.calls[1][1])).toContain("⚠️");
    expect(String(mock.sendMessage.mock.calls[2][1])).toContain("⚠️");
    expect(String(mock.sendMessage.mock.calls[3][1])).toContain("Alerta creada correctamente");
    expect(String(mock.sendMessage.mock.calls[3][1])).toContain("27.5 °C");

    // Verify ownership / IDOR protection
    const alerts = await env.DB.prepare(
      "SELECT id, enabled FROM telegram_alerts WHERE chat_id = 1001 ORDER BY id ASC",
    ).all<{ id: number; enabled: number }>();
    expect(alerts.results).toHaveLength(2);
    const firstId = alerts.results[0].id;

    await handleTelegramUpdate(testEnv, callbackUpdate(2002, `al:tog:${firstId}`), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, callbackUpdate(2002, `al:del:${firstId}`), mock.client, nowMs);
    expect(mock.answerCallbackQuery.mock.calls[5][1]).toBe("Alerta no encontrada.");
    expect(mock.answerCallbackQuery.mock.calls[5][2]).toBe(true);
    expect(mock.answerCallbackQuery.mock.calls[6][1]).toBe("Alerta no encontrada.");

    // Owner toggles and deletes
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, `al:tog:${firstId}`), mock.client, nowMs);
    const afterToggle = await env.DB.prepare(
      "SELECT enabled FROM telegram_alerts WHERE id = ?1",
    ).bind(firstId).first<{ enabled: number }>();
    expect(afterToggle?.enabled).toBe(0);

    await handleTelegramUpdate(testEnv, callbackUpdate(1001, `al:del:${firstId}`), mock.client, nowMs);
    const afterDelete = await env.DB.prepare(
      "SELECT id FROM telegram_alerts WHERE id = ?1",
    ).bind(firstId).first<{ id: number }>();
    expect(afterDelete).toBeNull();

    // Fill up to MAX_ALERTS_PER_USER and verify cap enforcement
    for (let i = 1; i < MAX_ALERTS_PER_USER; i += 1) {
      await handleTelegramUpdate(
        testEnv,
        callbackUpdate(1001, `al:set:wind_speed:gte:${20 + i}`),
        mock.client,
        nowMs,
      );
    }

    mock.answerCallbackQuery.mockClear();
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "al:new"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "al:set:temperature:gte:35"), mock.client, nowMs);
    expect(mock.answerCallbackQuery.mock.calls[0][2]).toBe(true);
    expect(mock.answerCallbackQuery.mock.calls[1][2]).toBe(true);

    const total = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM telegram_alerts WHERE chat_id = 1001",
    ).first<{ cnt: number }>();
    expect(total?.cnt).toBe(MAX_ALERTS_PER_USER);
  });

  it("supports schedule wizard, duplicate detection, custom HH:MM, IDOR protection, and MAX_SCHEDULES_PER_USER cap", async () => {
    const mock = makeMockClient();
    const testEnv = makeTestEnv();
    const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);

    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "sc:new"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "sc:h:8"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "sc:m:8:30"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "sc:d:8:30:weekdays"), mock.client, nowMs);

    expect(mock.answerCallbackQuery.mock.calls[3][1]).toBe("✅ Aviso programado");
    expect(String(mock.editMessageText.mock.calls[3][2])).toContain("08:30");

    // Duplicate detection
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "sc:d:8:30:weekdays"), mock.client, nowMs);
    expect(mock.answerCallbackQuery.mock.calls[4][1]).toBe("ℹ️ Ese aviso ya existe.");

    // Custom HH:MM input
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "sc:cust"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, messageUpdate(1001, "25:99"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, messageUpdate(1001, "08:15"), mock.client, nowMs);

    expect(String(mock.sendMessage.mock.calls[0][1])).toContain("Formato de hora no válido");
    expect(String(mock.sendMessage.mock.calls[1][1])).toContain("08:15");

    // Create schedule from custom time and test IDOR
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "sc:d:8:15:daily"), mock.client, nowMs);
    const scheds = await env.DB.prepare(
      "SELECT id, notify_time FROM telegram_schedules WHERE chat_id = 1001 ORDER BY id ASC",
    ).all<{ id: number; notify_time: string }>();
    expect(scheds.results.map((s) => s.notify_time)).toEqual(["08:30:00", "08:15:00"]);

    const schedId = scheds.results[0].id;
    await handleTelegramUpdate(testEnv, callbackUpdate(2002, `sc:tog:${schedId}`), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, callbackUpdate(2002, `sc:del:${schedId}`), mock.client, nowMs);
    expect(mock.answerCallbackQuery.mock.calls.at(-2)?.[1]).toBe("Aviso no encontrado.");
    expect(mock.answerCallbackQuery.mock.calls.at(-1)?.[1]).toBe("Aviso no encontrado.");

    // Fill up to MAX_SCHEDULES_PER_USER and verify cap on sc:new, sc:d, and /programar
    for (let i = 2; i < MAX_SCHEDULES_PER_USER; i += 1) {
      await handleTelegramUpdate(
        testEnv,
        callbackUpdate(1001, `sc:d:${9 + i}:00:daily`),
        mock.client,
        nowMs,
      );
    }

    mock.answerCallbackQuery.mockClear();
    mock.sendMessage.mockClear();
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "sc:new"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "sc:d:20:00:daily"), mock.client, nowMs);
    await handleTelegramUpdate(testEnv, messageUpdate(1001, "/programar"), mock.client, nowMs);

    expect(mock.answerCallbackQuery.mock.calls[0][2]).toBe(true);
    expect(mock.answerCallbackQuery.mock.calls[1][2]).toBe(true);
    expect(String(mock.sendMessage.mock.calls[0][1])).toContain("Has alcanzado el límite");
  });

  it("expires stale conversational state after 15 minutes and deactivates user on TelegramChatUnavailableError", async () => {
    const mock = makeMockClient();
    const testEnv = makeTestEnv();
    const t0 = Date.UTC(2026, 11, 2, 12, 0, 0);

    await handleTelegramUpdate(testEnv, callbackUpdate(1001, "al:cust:temperature:gte"), mock.client, t0);
    const tExpired = t0 + (STATE_TTL_MINUTES + 1) * 60_000;
    await handleTelegramUpdate(testEnv, messageUpdate(1001, "25"), mock.client, tExpired);

    expect(String(mock.sendMessage.mock.calls[0][1])).toContain("caducado");
    const userAfterExpire = await env.DB.prepare(
      "SELECT chat_state, chat_state_data FROM telegram_users WHERE chat_id = 1001",
    ).first<{ chat_state: string | null; chat_state_data: string | null }>();
    expect(userAfterExpire?.chat_state).toBeNull();
    expect(userAfterExpire?.chat_state_data).toBeNull();

    // Unavailable chat on sendMessage marks user inactive
    mock.sendMessage.mockRejectedValueOnce(
      new TelegramChatUnavailableError("bot was blocked"),
    );
    await handleTelegramUpdate(testEnv, messageUpdate(1001, "/menu"), mock.client, tExpired + 1000);

    const userAfterBlock = await env.DB.prepare(
      "SELECT is_active FROM telegram_users WHERE chat_id = 1001",
    ).first<{ is_active: number }>();
    expect(userAfterBlock?.is_active).toBe(0);
  });
});
