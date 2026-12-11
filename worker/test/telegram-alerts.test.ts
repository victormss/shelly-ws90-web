import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_HYSTERESIS,
  evaluateAlertsForReading,
  evaluateCondition,
  extractPresentMetrics,
  shouldResetTrigger,
  validateAlertThreshold,
} from "../src/telegram/alerts";
import {
  TelegramChatUnavailableError,
  TelegramClient,
} from "../src/telegram/client";
import type { Env, WeatherIngestPayload } from "../src/types";

function makeTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
    TZ: "Europe/Madrid",
    TELEGRAM_DRY_RUN: "false",
    ...overrides,
  };
}

async function seedUser(chatId: number, isActive = 1): Promise<void> {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  await env.DB.prepare(
    `
    INSERT INTO telegram_users (chat_id, username, first_name, is_active, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?5)
  `,
  )
    .bind(chatId, `user${chatId}`, `User ${chatId}`, isActive, now)
    .run();
}

async function seedAlert(params: {
  chatId: number;
  metric: string;
  operator: string;
  threshold: number;
  enabled?: number;
  isTriggered?: number;
  cooldownMinutes?: number;
  lastTriggeredAt?: number | null;
}): Promise<number> {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const row = await env.DB.prepare(
    `
    INSERT INTO telegram_alerts (
      chat_id, metric, operator, threshold,
      enabled, is_triggered, cooldown_minutes, last_triggered_at, created_at, updated_at
    )
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
    RETURNING id
  `,
  )
    .bind(
      params.chatId,
      params.metric,
      params.operator,
      params.threshold,
      params.enabled ?? 1,
      params.isTriggered ?? 0,
      params.cooldownMinutes ?? 60,
      params.lastTriggeredAt ?? null,
      now,
    )
    .first<{ id: number }>();
  return Number(row!.id);
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM telegram_schedules"),
    env.DB.prepare("DELETE FROM telegram_alerts"),
    env.DB.prepare("DELETE FROM telegram_users"),
    env.DB.prepare("DELETE FROM weather_data"),
    env.DB.prepare("DELETE FROM weather_records"),
  ]);
});

describe("Telegram alerts unit logic (parity with test_telegram_alerts.py)", () => {
  it("evaluates gte/lte boundaries and rejects unsupported operators", () => {
    expect(evaluateCondition(30.0, "gte", 30.0)).toBe(true);
    expect(evaluateCondition(30.1, "gte", 30.0)).toBe(true);
    expect(evaluateCondition(29.9, "gte", 30.0)).toBe(false);

    expect(evaluateCondition(5.0, "lte", 5.0)).toBe(true);
    expect(evaluateCondition(4.9, "lte", 5.0)).toBe(true);
    expect(evaluateCondition(5.1, "lte", 5.0)).toBe(false);

    expect(() => evaluateCondition(10.0, "eq", 10.0)).toThrow(
      /Unsupported alert operator/,
    );
  });

  it("respects hysteresis bands before resetting triggered alerts", () => {
    const tempHyst = ALERT_HYSTERESIS.temperature;
    expect(tempHyst).toBe(0.5);
    expect(shouldResetTrigger(29.6, "gte", 30.0, tempHyst)).toBe(false);
    expect(shouldResetTrigger(29.5, "gte", 30.0, tempHyst)).toBe(true);
    expect(shouldResetTrigger(5.4, "lte", 5.0, tempHyst)).toBe(false);
    expect(shouldResetTrigger(5.5, "lte", 5.0, tempHyst)).toBe(true);

    const windHyst = ALERT_HYSTERESIS.wind_speed;
    expect(shouldResetTrigger(38.1, "gte", 40.0, windHyst)).toBe(false);
    expect(shouldResetTrigger(38.0, "gte", 40.0, windHyst)).toBe(true);

    const humHyst = ALERT_HYSTERESIS.humidity;
    expect(shouldResetTrigger(31.9, "lte", 30.0, humHyst)).toBe(false);
    expect(shouldResetTrigger(32.0, "lte", 30.0, humHyst)).toBe(true);
  });

  it.each([
    ["temperature", "28.5", 28.5],
    ["temperature", "28,5", 28.5],
    ["temperature", " -10,2 ", -10.2],
    ["temperature", "-60", -60.0],
    ["temperature", "60", 60.0],
    ["wind_speed", "0", 0.0],
    ["wind_speed", "500", 500.0],
    ["humidity", "0", 0.0],
    ["humidity", "100", 100.0],
  ] as const)(
    "parses valid threshold (%s, %j) -> %s",
    (metric, rawValue, expected) => {
      expect(validateAlertThreshold(metric, rawValue)).toBe(expected);
    },
  );

  it.each([
    ["temperature", ""],
    ["temperature", "   "],
    ["temperature", "abc"],
    ["temperature", "NaN"],
    ["temperature", "nan"],
    ["temperature", "Inf"],
    ["temperature", "-Inf"],
    ["temperature", "-Infinity"],
    ["temperature", "0x10"],
    ["temperature", "-60.1"],
    ["temperature", "60.1"],
    ["wind_speed", "-0.1"],
    ["wind_speed", "500.1"],
    ["humidity", "-0.1"],
    ["humidity", "100.1"],
    ["pressure", "1013"],
  ] as const)(
    "rejects invalid or out-of-range threshold (%s, %j)",
    (metric, rawValue) => {
      expect(() => validateAlertThreshold(metric, rawValue)).toThrow();
    },
  );

  it("extractPresentMetrics skips null and non-finite values", () => {
    const data: WeatherIngestPayload = {
      temperature: Number.NaN,
      humidity: Infinity,
      wind_speed: 14.2,
      pressure: 1013.0,
    };
    expect(extractPresentMetrics(data)).toEqual({ wind_speed: 14.2 });
  });
});

describe("evaluateAlertsForReading with D1", () => {
  it("exits early when Telegram is disabled or no alertable metrics are present", async () => {
    await seedUser(1001);
    await seedAlert({
      chatId: 1001,
      metric: "temperature",
      operator: "gte",
      threshold: 20,
    });

    const sendMock = vi.fn();
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    await evaluateAlertsForReading(
      makeTestEnv({ TELEGRAM_BOT_TOKEN: "" }),
      { temperature: 30.0 },
      Date.UTC(2026, 11, 2, 14, 0, 0),
    );

    await evaluateAlertsForReading(
      makeTestEnv(),
      { pressure: 1013.0, rain: 0.0 },
      Date.UTC(2026, 11, 2, 14, 0, 0),
      client,
    );

    expect(sendMock).not.toHaveBeenCalled();
    const alert = await env.DB.prepare(
      "SELECT is_triggered FROM telegram_alerts WHERE chat_id = 1001",
    ).first<{ is_triggered: number }>();
    expect(alert?.is_triggered).toBe(0);
  });

  it("atomically claims breached alert in D1 and sends notification", async () => {
    await seedUser(1001);
    const alertId = await seedAlert({
      chatId: 1001,
      metric: "temperature",
      operator: "gte",
      threshold: 30.0,
    });

    const sendMock = vi.fn().mockResolvedValue({ ok: true });
    const client = { sendMessage: sendMock } as unknown as TelegramClient;
    const ts = Date.UTC(2026, 11, 2, 14, 0, 0);

    await evaluateAlertsForReading(
      makeTestEnv(),
      { temperature: 32.4, humidity: null, wind_speed: null },
      ts,
      client,
    );

    expect(sendMock).toHaveBeenCalledTimes(1);
    const [chatId, text] = sendMock.mock.calls[0] as [number, string];
    expect(chatId).toBe(1001);
    expect(text).toContain("32.4 °C");
    expect(text).toContain("30.0 °C");

    const row = await env.DB.prepare(
      "SELECT is_triggered, last_triggered_at FROM telegram_alerts WHERE id = ?1",
    )
      .bind(alertId)
      .first<{ is_triggered: number; last_triggered_at: number | null }>();
    expect(row?.is_triggered).toBe(1);
    expect(row?.last_triggered_at).toBe(ts);
  });

  it("respects already triggered alerts and cooldown anti-spam window", async () => {
    const ts = Date.UTC(2026, 11, 2, 14, 0, 0);
    await seedUser(1001);
    await seedUser(1002);

    // Already triggered (still inside hysteresis band > 29.5)
    await seedAlert({
      chatId: 1001,
      metric: "temperature",
      operator: "gte",
      threshold: 30.0,
      isTriggered: 1,
      lastTriggeredAt: ts - 120 * 60_000,
    });

    // Not triggered, but within 60-minute cooldown (last triggered 30 min ago)
    await seedAlert({
      chatId: 1002,
      metric: "temperature",
      operator: "gte",
      threshold: 30.0,
      isTriggered: 0,
      cooldownMinutes: 60,
      lastTriggeredAt: ts - 30 * 60_000,
    });

    const sendMock = vi.fn();
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    await evaluateAlertsForReading(
      makeTestEnv(),
      { temperature: 31.0 },
      ts,
      client,
    );

    expect(sendMock).not.toHaveBeenCalled();
  });

  it("resets is_triggered to 0 once reading recovers past hysteresis", async () => {
    const ts = Date.UTC(2026, 11, 2, 18, 0, 0);
    await seedUser(1001);
    const alertId = await seedAlert({
      chatId: 1001,
      metric: "temperature",
      operator: "gte",
      threshold: 30.0,
      isTriggered: 1,
      lastTriggeredAt: ts - 180 * 60_000,
    });

    const sendMock = vi.fn();
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    await evaluateAlertsForReading(
      makeTestEnv(),
      { temperature: 29.5 },
      ts,
      client,
    );

    expect(sendMock).not.toHaveBeenCalled();
    const row = await env.DB.prepare(
      "SELECT is_triggered FROM telegram_alerts WHERE id = ?1",
    )
      .bind(alertId)
      .first<{ is_triggered: number }>();
    expect(row?.is_triggered).toBe(0);
  });

  it("deactivates user on TelegramChatUnavailableError", async () => {
    const ts = Date.UTC(2026, 11, 2, 14, 0, 0);
    await seedUser(9999, 1);
    await seedAlert({
      chatId: 9999,
      metric: "wind_speed",
      operator: "gte",
      threshold: 30.0,
    });

    const sendMock = vi
      .fn()
      .mockRejectedValue(new TelegramChatUnavailableError("bot was blocked"));
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    await evaluateAlertsForReading(
      makeTestEnv(),
      { wind_speed: 42.0 },
      ts,
      client,
    );

    const user = await env.DB.prepare(
      "SELECT is_active FROM telegram_users WHERE chat_id = 9999",
    ).first<{ is_active: number }>();
    expect(user?.is_active).toBe(0);
  });

  it("enforces TELEGRAM_ALLOWED_CHAT_IDS allowlist filtering", async () => {
    const ts = Date.UTC(2026, 11, 2, 14, 0, 0);
    await seedUser(1001, 1);
    await seedUser(9999, 1);
    await seedAlert({
      chatId: 1001,
      metric: "temperature",
      operator: "gte",
      threshold: 30.0,
    });
    const blockedAlertId = await seedAlert({
      chatId: 9999,
      metric: "temperature",
      operator: "gte",
      threshold: 30.0,
    });

    const sendMock = vi.fn().mockResolvedValue({ ok: true });
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    await evaluateAlertsForReading(
      makeTestEnv({ TELEGRAM_ALLOWED_CHAT_IDS: "2002, 1001" }),
      { temperature: 33.0 },
      ts,
      client,
    );

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][0]).toBe(1001);

    const blockedAlert = await env.DB.prepare(
      "SELECT is_triggered FROM telegram_alerts WHERE id = ?1",
    )
      .bind(blockedAlertId)
      .first<{ is_triggered: number }>();
    expect(blockedAlert?.is_triggered).toBe(0);
  });

  it("claims alerts in D1 but skips sendMessage when TELEGRAM_DRY_RUN is true", async () => {
    const ts = Date.UTC(2026, 11, 2, 14, 0, 0);
    await seedUser(1001, 1);
    const alertId = await seedAlert({
      chatId: 1001,
      metric: "temperature",
      operator: "gte",
      threshold: 25.0,
    });

    const sendMock = vi.fn();
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    await evaluateAlertsForReading(
      makeTestEnv({ TELEGRAM_DRY_RUN: "true" }),
      { temperature: 28.0 },
      ts,
      client,
    );

    expect(sendMock).not.toHaveBeenCalled();
    const row = await env.DB.prepare(
      "SELECT is_triggered FROM telegram_alerts WHERE id = ?1",
    )
      .bind(alertId)
      .first<{ is_triggered: number }>();
    expect(row?.is_triggered).toBe(1);
  });
});
