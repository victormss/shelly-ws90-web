import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TelegramChatUnavailableError,
  TelegramClient,
} from "../src/telegram/client";
import { processDueSchedules } from "../src/telegram/scheduler";
import type { Env } from "../src/types";
import { computeDueWindow, dayMatchesMode } from "../src/utils/time";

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

async function seedSchedule(params: {
  chatId: number;
  notifyTime: string;
  daysMode?: string;
  enabled?: number;
  lastSentDate?: string | null;
}): Promise<number> {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const row = await env.DB.prepare(
    `
    INSERT INTO telegram_schedules (
      chat_id, notify_time, days_mode, enabled, last_sent_date, created_at, updated_at
    )
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
    RETURNING id
  `,
  )
    .bind(
      params.chatId,
      params.notifyTime,
      params.daysMode ?? "daily",
      params.enabled ?? 1,
      params.lastSentDate ?? null,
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

describe("Telegram scheduler (parity with test_telegram_scheduler.py)", () => {
  it("matches day modes and computes midnight-clamped due window", () => {
    // 2026-12-02 is Wednesday in Europe/Madrid
    const wed = Date.UTC(2026, 11, 2, 7, 30, 0);
    expect(dayMatchesMode(wed, "daily", "Europe/Madrid")).toBe(true);
    expect(dayMatchesMode(wed, "weekdays", "Europe/Madrid")).toBe(true);
    expect(dayMatchesMode(wed, "weekends", "Europe/Madrid")).toBe(false);
    expect(dayMatchesMode(wed, "invalid", "Europe/Madrid")).toBe(false);

    // 2026-12-05 is Saturday
    const sat = Date.UTC(2026, 11, 5, 8, 0, 0);
    expect(dayMatchesMode(sat, "weekdays", "Europe/Madrid")).toBe(false);
    expect(dayMatchesMode(sat, "weekends", "Europe/Madrid")).toBe(true);

    expect(computeDueWindow(wed, 15, "Europe/Madrid")).toEqual({
      localDate: "2026-12-02",
      windowStart: "08:15:00",
      nowTime: "08:30:00",
    });

    // 2026-12-01 23:05 UTC == 2026-12-02 00:05 Europe/Madrid -> clamps at 00:00:00
    expect(
      computeDueWindow(Date.UTC(2026, 11, 1, 23, 5, 0), 15, "Europe/Madrid"),
    ).toEqual({
      localDate: "2026-12-02",
      windowStart: "00:00:00",
      nowTime: "00:05:00",
    });
  });

  it("returns 0 without DB writes when Telegram is disabled", async () => {
    await seedUser(101);
    await seedSchedule({ chatId: 101, notifyTime: "08:30:00" });

    const count = await processDueSchedules(
      makeTestEnv({ TELEGRAM_BOT_TOKEN: "" }),
      Date.UTC(2026, 11, 2, 7, 30, 0),
    );
    expect(count).toBe(0);

    const sched = await env.DB.prepare(
      "SELECT last_sent_date FROM telegram_schedules WHERE chat_id = 101",
    ).first<{ last_sent_date: string | null }>();
    expect(sched?.last_sent_date).toBeNull();
  });

  it("returns 0 when no schedules fall within the due window", async () => {
    await seedUser(101);
    await seedSchedule({ chatId: 101, notifyTime: "09:00:00" });

    const sendMock = vi.fn();
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    const count = await processDueSchedules(
      makeTestEnv(),
      Date.UTC(2026, 11, 2, 7, 30, 0), // 08:30 Madrid
      client,
    );
    expect(count).toBe(0);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("converts UTC to Europe/Madrid, claims due schedules atomically, and dispatches reports", async () => {
    // 2026-12-01 23:30 UTC == 2026-12-02 00:30 Europe/Madrid (Wednesday)
    const nowMs = Date.UTC(2026, 11, 1, 23, 30, 0);
    const readingMs = Date.UTC(2026, 11, 1, 23, 25, 0);

    await env.DB.prepare(
      `
      INSERT INTO weather_data (
        ts, temperature, humidity, pressure,
        wind_speed, wind_direction, wind_gust, rain, uv_index, illuminance
      ) VALUES (?1, 11.2, 78, 1018, 6.5, 180, 12.0, 0.0, 0.0, 0.0)
    `,
    )
      .bind(readingMs)
      .run();

    await env.DB.prepare(
      `
      INSERT INTO weather_records (
        period_type, period_key, metric, stat_type, value, recorded_at, updated_at
      ) VALUES ('daily', '2026-12-02', 'temperature', 'min', 10.8, ?1, ?1)
    `,
    )
      .bind(readingMs)
      .run();

    await seedUser(101, 1);
    await seedUser(202, 1);
    await seedUser(303, 0); // inactive user should not be claimed

    const s1 = await seedSchedule({
      chatId: 101,
      notifyTime: "00:30:00",
      daysMode: "daily",
    });
    const s2 = await seedSchedule({
      chatId: 202,
      notifyTime: "00:20:00",
      daysMode: "weekdays",
    });
    await seedSchedule({
      chatId: 202,
      notifyTime: "00:25:00",
      daysMode: "weekends", // Wednesday != weekend
    });
    await seedSchedule({
      chatId: 101,
      notifyTime: "00:25:00",
      daysMode: "daily",
      lastSentDate: "2026-12-02", // already sent today
    });
    await seedSchedule({
      chatId: 303,
      notifyTime: "00:25:00",
      daysMode: "daily",
    });

    const sendMock = vi.fn().mockResolvedValue({ ok: true });
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    const count = await processDueSchedules(makeTestEnv(), nowMs, client);
    expect(count).toBe(2);
    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(sendMock.mock.calls.map((c) => c[0])).toEqual([101, 202]);

    const sentText = String(sendMock.mock.calls[0][1]);
    expect(sentText).toContain("Aviso meteorológico programado");
    expect(sentText).toContain("11.2 °C");
    expect(sentText).toContain("10.8 °C");

    const claimed1 = await env.DB.prepare(
      "SELECT last_sent_date FROM telegram_schedules WHERE id = ?1",
    )
      .bind(s1)
      .first<{ last_sent_date: string | null }>();
    const claimed2 = await env.DB.prepare(
      "SELECT last_sent_date FROM telegram_schedules WHERE id = ?1",
    )
      .bind(s2)
      .first<{ last_sent_date: string | null }>();
    expect(claimed1?.last_sent_date).toBe("2026-12-02");
    expect(claimed2?.last_sent_date).toBe("2026-12-02");

    // Second invocation in the same window is idempotent
    const secondCount = await processDueSchedules(makeTestEnv(), nowMs, client);
    expect(secondCount).toBe(0);
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it("deactivates unreachable chat on TelegramChatUnavailableError", async () => {
    const nowMs = Date.UTC(2026, 11, 2, 7, 30, 0); // 08:30 Madrid
    await seedUser(101, 1);
    await seedUser(202, 1);
    await seedSchedule({ chatId: 101, notifyTime: "08:30:00" });
    await seedSchedule({ chatId: 202, notifyTime: "08:30:00" });

    const sendMock = vi
      .fn()
      .mockRejectedValueOnce(new TelegramChatUnavailableError("chat not found"))
      .mockResolvedValueOnce({ ok: true });
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    const count = await processDueSchedules(makeTestEnv(), nowMs, client);
    expect(count).toBe(2);

    const u101 = await env.DB.prepare(
      "SELECT is_active FROM telegram_users WHERE chat_id = 101",
    ).first<{ is_active: number }>();
    const u202 = await env.DB.prepare(
      "SELECT is_active FROM telegram_users WHERE chat_id = 202",
    ).first<{ is_active: number }>();
    expect(u101?.is_active).toBe(0);
    expect(u202?.is_active).toBe(1);
  });

  it("enforces TELEGRAM_ALLOWED_CHAT_IDS allowlist filtering", async () => {
    const nowMs = Date.UTC(2026, 11, 2, 7, 30, 0);
    await seedUser(101, 1);
    await seedUser(999, 1);
    await seedSchedule({ chatId: 101, notifyTime: "08:30:00" });
    const blockedId = await seedSchedule({ chatId: 999, notifyTime: "08:30:00" });

    const sendMock = vi.fn().mockResolvedValue({ ok: true });
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    const count = await processDueSchedules(
      makeTestEnv({ TELEGRAM_ALLOWED_CHAT_IDS: "202, 101" }),
      nowMs,
      client,
    );
    expect(count).toBe(1);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][0]).toBe(101);

    const blockedRow = await env.DB.prepare(
      "SELECT last_sent_date FROM telegram_schedules WHERE id = ?1",
    )
      .bind(blockedId)
      .first<{ last_sent_date: string | null }>();
    expect(blockedRow?.last_sent_date).toBeNull();
  });

  it("claims schedules in D1 but skips sendMessage when TELEGRAM_DRY_RUN is true", async () => {
    const nowMs = Date.UTC(2026, 11, 2, 7, 30, 0);
    await seedUser(101, 1);
    const s1 = await seedSchedule({ chatId: 101, notifyTime: "08:30:00" });

    const sendMock = vi.fn();
    const client = { sendMessage: sendMock } as unknown as TelegramClient;

    const count = await processDueSchedules(
      makeTestEnv({ TELEGRAM_DRY_RUN: "true" }),
      nowMs,
      client,
    );
    expect(count).toBe(1);
    expect(sendMock).not.toHaveBeenCalled();

    const row = await env.DB.prepare(
      "SELECT last_sent_date FROM telegram_schedules WHERE id = ?1",
    )
      .bind(s1)
      .first<{ last_sent_date: string | null }>();
    expect(row?.last_sent_date).toBe("2026-12-02");
  });
});
