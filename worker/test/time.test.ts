import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  computeDueWindow,
  computeIsoWeek,
  computePeriodKeys,
  dayMatchesMode,
  formatLocalDateTime,
  getLocalDayStartUtcMs,
  getLocalParts,
  getUtcHourBucketMs,
  toIsoTimestamp,
} from "../src/utils/time";

describe("computePeriodKeys & computeIsoWeek (parity with weather-api/tests/test_records.py)", () => {
  it("maps UTC 23:15 on 2026-11-25 to 2026-11-26 in Europe/Madrid (UTC+1)", () => {
    const ts = Date.UTC(2026, 10, 25, 23, 15, 0);
    expect(computePeriodKeys(ts, "Europe/Madrid")).toEqual({
      daily: "2026-11-26",
      weekly: "2026-W48",
      monthly: "2026-11",
      yearly: "2026",
      all_time: "all",
    });
  });

  it("keeps UTC 22:48 on 2026-11-25 on 2026-11-25 in Europe/Madrid (23:48)", () => {
    const ts = Date.UTC(2026, 10, 25, 22, 48, 0);
    const keys = computePeriodKeys(ts, "Europe/Madrid");
    expect(keys.daily).toBe("2026-11-25");
    expect(keys.weekly).toBe("2026-W48");
  });

  it("formats ISO week boundaries cleanly across New Year crossovers", () => {
    // 2026-01-01 (Thursday) -> 2026-W01
    const jan1_2026 = Date.UTC(2026, 0, 1, 12, 0, 0);
    expect(computePeriodKeys(jan1_2026, "Europe/Madrid")).toEqual({
      daily: "2026-01-01",
      weekly: "2026-W01",
      monthly: "2026-01",
      yearly: "2026",
      all_time: "all",
    });

    // 2024-12-30 (Monday) belongs to ISO week 2025-W01 while calendar year is 2024
    expect(computeIsoWeek(2024, 12, 30)).toEqual({ isoYear: 2025, isoWeek: 1 });
    // 2024-12-29 23:30 UTC == 2024-12-30 00:30 Europe/Madrid
    const madridDec30 = Date.UTC(2024, 11, 29, 23, 30, 0);
    expect(computePeriodKeys(madridDec30, "Europe/Madrid")).toEqual({
      daily: "2024-12-30",
      weekly: "2025-W01",
      monthly: "2024-12",
      yearly: "2024",
      all_time: "all",
    });

    // 2027-01-01 (Friday) belongs to ISO week 2026-W53
    expect(computeIsoWeek(2027, 1, 1)).toEqual({ isoYear: 2026, isoWeek: 53 });
    // 2021-01-03 (Sunday) belongs to ISO week 2020-W53
    expect(computeIsoWeek(2021, 1, 3)).toEqual({ isoYear: 2020, isoWeek: 53 });
  });
});

describe("Europe/Madrid DST transitions & getLocalDayStartUtcMs", () => {
  it("handles 23-hour spring-forward DST day (2026-03-29 CET -> CEST)", () => {
    // 2026-03-29 00:00:00 Madrid (CET, UTC+1) == 2026-03-28T23:00:00.000Z
    const expectedDayStart = Date.UTC(2026, 2, 28, 23, 0, 0);

    // Before jump: 00:30 UTC -> 01:30 CET
    const beforeJump = Date.UTC(2026, 2, 29, 0, 30, 0);
    expect(getLocalParts(beforeJump, "Europe/Madrid")).toMatchObject({
      year: 2026,
      month: 3,
      day: 29,
      hour: 1,
      minute: 30,
      weekday: 6, // Sunday
    });
    expect(getLocalDayStartUtcMs(beforeJump, "Europe/Madrid")).toBe(expectedDayStart);

    // After jump: 01:30 UTC -> 03:30 CEST (02:00 jumped to 03:00)
    const afterJump = Date.UTC(2026, 2, 29, 1, 30, 0);
    expect(getLocalParts(afterJump, "Europe/Madrid")).toMatchObject({
      year: 2026,
      month: 3,
      day: 29,
      hour: 3,
      minute: 30,
      weekday: 6,
    });
    expect(getLocalDayStartUtcMs(afterJump, "Europe/Madrid")).toBe(expectedDayStart);

    // Late evening CEST: 21:30 UTC -> 23:30 CEST (still 2026-03-29)
    const lateEvening = Date.UTC(2026, 2, 29, 21, 30, 0);
    expect(getLocalDayStartUtcMs(lateEvening, "Europe/Madrid")).toBe(expectedDayStart);

    // Next local day 2026-03-30 starts at 2026-03-29T22:00:00.000Z (23 hours later)
    const nextDay = Date.UTC(2026, 2, 30, 12, 0, 0);
    const nextDayStart = getLocalDayStartUtcMs(nextDay, "Europe/Madrid");
    expect(nextDayStart).toBe(Date.UTC(2026, 2, 29, 22, 0, 0));
    expect(nextDayStart - expectedDayStart).toBe(23 * 3_600_000);
  });

  it("handles 25-hour autumn fall-back DST day (2026-10-25 CEST -> CET)", () => {
    // 2026-10-25 00:00:00 Madrid (CEST, UTC+2) == 2026-10-24T22:00:00.000Z
    const expectedDayStart = Date.UTC(2026, 9, 24, 22, 0, 0);

    // Before fall-back: 00:30 UTC -> 02:30 CEST
    const beforeFallBack = Date.UTC(2026, 9, 25, 0, 30, 0);
    expect(getLocalParts(beforeFallBack, "Europe/Madrid")).toMatchObject({
      year: 2026,
      month: 10,
      day: 25,
      hour: 2,
      minute: 30,
      weekday: 6, // Sunday
    });
    expect(getLocalDayStartUtcMs(beforeFallBack, "Europe/Madrid")).toBe(
      expectedDayStart,
    );

    // After fall-back: 01:30 UTC -> 02:30 CET
    const afterFallBack = Date.UTC(2026, 9, 25, 1, 30, 0);
    expect(getLocalParts(afterFallBack, "Europe/Madrid")).toMatchObject({
      year: 2026,
      month: 10,
      day: 25,
      hour: 2,
      minute: 30,
      weekday: 6,
    });
    expect(getLocalDayStartUtcMs(afterFallBack, "Europe/Madrid")).toBe(
      expectedDayStart,
    );

    // Afternoon CET: 15:00 UTC -> 16:00 CET
    const afternoon = Date.UTC(2026, 9, 25, 15, 0, 0);
    expect(getLocalDayStartUtcMs(afternoon, "Europe/Madrid")).toBe(expectedDayStart);

    // Next local day 2026-10-26 starts at 2026-10-25T23:00:00.000Z (25 hours later)
    const nextDay = Date.UTC(2026, 9, 26, 12, 0, 0);
    const nextDayStart = getLocalDayStartUtcMs(nextDay, "Europe/Madrid");
    expect(nextDayStart).toBe(Date.UTC(2026, 9, 25, 23, 0, 0));
    expect(nextDayStart - expectedDayStart).toBe(25 * 3_600_000);
  });
});

describe("dayMatchesMode & computeDueWindow (parity with scheduler.py)", () => {
  it("distinguishes daily, weekdays (Mon-Fri), weekends (Sat-Sun), and invalid modes", () => {
    const cases: Array<[number, boolean, boolean, boolean, number]> = [
      // 2026-11-30 Mon .. 2026-12-04 Fri at 08:00 UTC
      [Date.UTC(2026, 10, 30, 8, 0, 0), true, true, false, 0],
      [Date.UTC(2026, 11, 2, 8, 0, 0), true, true, false, 2],
      [Date.UTC(2026, 11, 4, 8, 0, 0), true, true, false, 4],
      // 2026-12-05 Sat & 2026-12-06 Sun at 08:00 UTC
      [Date.UTC(2026, 11, 5, 8, 0, 0), true, false, true, 5],
      [Date.UTC(2026, 11, 6, 8, 0, 0), true, false, true, 6],
    ];

    for (const [ts, expDaily, expWeekdays, expWeekends, expWeekday] of cases) {
      expect(getLocalParts(ts, "Europe/Madrid").weekday).toBe(expWeekday);
      expect(dayMatchesMode(ts, "daily", "Europe/Madrid")).toBe(expDaily);
      expect(dayMatchesMode(ts, "weekdays", "Europe/Madrid")).toBe(expWeekdays);
      expect(dayMatchesMode(ts, "weekends", "Europe/Madrid")).toBe(expWeekends);
      expect(dayMatchesMode(ts, "invalid", "Europe/Madrid")).toBe(false);
    }

    // Friday 23:30 UTC -> Saturday 00:30 in Europe/Madrid
    const friLateUtc = Date.UTC(2026, 11, 4, 23, 30, 0);
    expect(dayMatchesMode(friLateUtc, "weekdays", "Europe/Madrid")).toBe(false);
    expect(dayMatchesMode(friLateUtc, "weekends", "Europe/Madrid")).toBe(true);
  });

  it("subtracts 15 minutes and clamps windowStart at 00:00:00 across midnight", () => {
    // 07:30:00 UTC == 08:30:00 Europe/Madrid (UTC+1)
    expect(
      computeDueWindow(Date.UTC(2026, 11, 2, 7, 30, 0), 15, "Europe/Madrid"),
    ).toEqual({
      localDate: "2026-12-02",
      windowStart: "08:15:00",
      nowTime: "08:30:00",
    });

    // 2026-12-01 23:05:00 UTC == 2026-12-02 00:05:00 Europe/Madrid -> clamped to 00:00:00
    expect(
      computeDueWindow(Date.UTC(2026, 11, 1, 23, 5, 0), 15, "Europe/Madrid"),
    ).toEqual({
      localDate: "2026-12-02",
      windowStart: "00:00:00",
      nowTime: "00:05:00",
    });

    // Exact midnight 00:00:00 Europe/Madrid
    expect(
      computeDueWindow(Date.UTC(2026, 11, 1, 23, 0, 0), 15, "Europe/Madrid"),
    ).toEqual({
      localDate: "2026-12-02",
      windowStart: "00:00:00",
      nowTime: "00:00:00",
    });
  });

  it("formats hour buckets, ISO strings, and Spanish DD/MM/YYYY HH:MM timestamps", () => {
    const ts = Date.UTC(2026, 10, 25, 23, 15, 42, 500);
    expect(getUtcHourBucketMs(ts)).toBe(Date.UTC(2026, 10, 25, 23, 0, 0, 0));
    expect(toIsoTimestamp(ts)).toBe("2026-11-25T23:15:42.500Z");
    expect(formatLocalDateTime(ts, "Europe/Madrid", true)).toBe("26/11/2026 00:15");
    expect(formatLocalDateTime(ts, "Europe/Madrid", true, false)).toBe("26/11 00:15");
    expect(formatLocalDateTime(ts, "Europe/Madrid", false)).toBe("00:15");
  });
});

describe("D1 SQLite schema verification (0001_init.sql)", () => {
  it("creates all required tables, WITHOUT ROWID on weather_records, and identical aggregate columns", async () => {
    const tableListResult = await env.DB.prepare("PRAGMA table_list").all<{
      name: string;
      type: string;
      wr: number;
    }>();

    const tablesByName = new Map(
      tableListResult.results.map((row) => [row.name, row]),
    );

    const expectedTables = [
      "weather_data",
      "hourly_weather_stats",
      "daily_weather_stats",
      "weather_records",
      "telegram_users",
      "telegram_alerts",
      "telegram_schedules",
    ];

    for (const tableName of expectedTables) {
      expect(tablesByName.has(tableName)).toBe(true);
    }

    // weather_records MUST use WITHOUT ROWID (wr === 1) and have no extra secondary indexes
    expect(tablesByName.get("weather_records")?.wr).toBe(1);

    const recordIndexes = await env.DB.prepare(
      "PRAGMA index_list('weather_records')",
    ).all<{ name: string; origin: string }>();
    const nonPkIndexes = recordIndexes.results.filter((idx) => idx.origin !== "pk");
    expect(nonPkIndexes).toEqual([]);

    // hourly_weather_stats and daily_weather_stats must share identical column layouts including wind_dir_*
    const hourlyCols = await env.DB.prepare(
      "PRAGMA table_info('hourly_weather_stats')",
    ).all<{ name: string; type: string }>();
    const dailyCols = await env.DB.prepare(
      "PRAGMA table_info('daily_weather_stats')",
    ).all<{ name: string; type: string }>();

    const hourlyNames = hourlyCols.results.map((c) => c.name);
    const dailyNames = dailyCols.results.map((c) => c.name);
    expect(hourlyNames).toEqual(dailyNames);
    expect(hourlyNames).toContain("wind_dir_sum");
    expect(hourlyNames).toContain("wind_dir_n");

    // Partial indexes on telegram_alerts and telegram_schedules must exist
    const alertIndexes = await env.DB.prepare(
      "PRAGMA index_list('telegram_alerts')",
    ).all<{ name: string }>();
    expect(alertIndexes.results.map((i) => i.name)).toEqual(
      expect.arrayContaining([
        "idx_telegram_alerts_chat_id",
        "idx_telegram_alerts_active",
      ]),
    );

    const scheduleIndexes = await env.DB.prepare(
      "PRAGMA index_list('telegram_schedules')",
    ).all<{ name: string }>();
    expect(scheduleIndexes.results.map((i) => i.name)).toEqual(
      expect.arrayContaining([
        "idx_telegram_schedules_chat_id",
        "idx_telegram_schedules_due",
      ]),
    );
  });
});
