import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  isTelegramDryRun,
  isTelegramEnabled,
  parseAllowedChatIds,
} from "../src/types";
import {
  constantTimeEqual,
  verifyBearerToken,
  verifyTelegramSecret,
} from "../src/utils/auth";
import { purgeEdgeCachePaths, withEdgeCache } from "../src/utils/cache";
import { SECURITY_HEADERS } from "../src/utils/securityHeaders";

const EXPECTED_SECRET = "super-secret-token-12345";

describe("constantTimeEqual", () => {
  it("returns true for identical ASCII, empty, and multi-byte UTF-8 strings", async () => {
    expect(await constantTimeEqual(EXPECTED_SECRET, EXPECTED_SECRET)).toBe(true);
    expect(await constantTimeEqual("", "")).toBe(true);
    expect(
      await constantTimeEqual(
        "token-con-acentos-áéíóú-ñ-🌤️",
        "token-con-acentos-áéíóú-ñ-🌤️",
      ),
    ).toBe(true);
  });

  it("returns false safely for different strings of equal or disparate byte lengths", async () => {
    expect(await constantTimeEqual("wrong-token-abcde-123456", EXPECTED_SECRET)).toBe(false);
    expect(await constantTimeEqual("", EXPECTED_SECRET)).toBe(false);
    expect(await constantTimeEqual("x", EXPECTED_SECRET)).toBe(false);
    expect(await constantTimeEqual("a".repeat(512), EXPECTED_SECRET)).toBe(false);
    expect(
      await constantTimeEqual("token-con-acentos-áéíóú-ñ", EXPECTED_SECRET),
    ).toBe(false);
  });
});

describe("verifyBearerToken (parity with weather-api/tests/test_auth.py)", () => {
  it("authenticates a valid Bearer API key", async () => {
    const result = await verifyBearerToken(
      `Bearer ${EXPECTED_SECRET}`,
      EXPECTED_SECRET,
    );
    expect(result).toEqual({ ok: true, token: EXPECTED_SECRET });
  });

  it("accepts case-insensitive Bearer scheme prefix", async () => {
    const result = await verifyBearerToken(
      `bearer ${EXPECTED_SECRET}`,
      EXPECTED_SECRET,
    );
    expect(result).toEqual({ ok: true, token: EXPECTED_SECRET });
  });

  it("rejects an incorrect API key with 403 Invalid API key", async () => {
    const result = await verifyBearerToken(
      "Bearer wrong-token-abcde",
      EXPECTED_SECRET,
    );
    expect(result).toEqual({
      ok: false,
      status: 403,
      detail: "Invalid API key",
    });
  });

  it("rejects empty Bearer credentials with 403 Invalid API key", async () => {
    expect(await verifyBearerToken("Bearer ", EXPECTED_SECRET)).toEqual({
      ok: false,
      status: 403,
      detail: "Invalid API key",
    });
    expect(await verifyBearerToken("Bearer", EXPECTED_SECRET)).toEqual({
      ok: false,
      status: 403,
      detail: "Invalid API key",
    });
  });

  it("handles Unicode accents and special characters without crashing", async () => {
    const mismatch = await verifyBearerToken(
      "Bearer token-con-acentos-áéíóú-ñ",
      EXPECTED_SECRET,
    );
    expect(mismatch).toEqual({
      ok: false,
      status: 403,
      detail: "Invalid API key",
    });

    const unicodeSecret = "clave-secreta-áéíóú-ñ";
    const match = await verifyBearerToken(
      `Bearer ${unicodeSecret}`,
      unicodeSecret,
    );
    expect(match).toEqual({ ok: true, token: unicodeSecret });
  });

  it("handles shorter and much longer tokens safely", async () => {
    expect(await verifyBearerToken("Bearer a", EXPECTED_SECRET)).toEqual({
      ok: false,
      status: 403,
      detail: "Invalid API key",
    });
    expect(
      await verifyBearerToken(`Bearer ${"z".repeat(1024)}`, EXPECTED_SECRET),
    ).toEqual({
      ok: false,
      status: 403,
      detail: "Invalid API key",
    });
  });

  it("rejects missing or non-Bearer Authorization headers with 403 Not authenticated", async () => {
    expect(await verifyBearerToken(null, EXPECTED_SECRET)).toEqual({
      ok: false,
      status: 403,
      detail: "Not authenticated",
    });
    expect(await verifyBearerToken(undefined, EXPECTED_SECRET)).toEqual({
      ok: false,
      status: 403,
      detail: "Not authenticated",
    });
    expect(await verifyBearerToken("", EXPECTED_SECRET)).toEqual({
      ok: false,
      status: 403,
      detail: "Not authenticated",
    });
    expect(
      await verifyBearerToken(`Basic ${EXPECTED_SECRET}`, EXPECTED_SECRET),
    ).toEqual({
      ok: false,
      status: 403,
      detail: "Not authenticated",
    });
    expect(
      await verifyBearerToken(`Token ${EXPECTED_SECRET}`, EXPECTED_SECRET),
    ).toEqual({
      ok: false,
      status: 403,
      detail: "Not authenticated",
    });
  });

  it("never authenticates when API_SECRET_KEY is unconfigured or blank", async () => {
    expect(await verifyBearerToken("Bearer ", "")).toEqual({
      ok: false,
      status: 403,
      detail: "Invalid API key",
    });
    expect(await verifyBearerToken("Bearer anything", undefined)).toEqual({
      ok: false,
      status: 403,
      detail: "Invalid API key",
    });
    expect(await verifyBearerToken("Bearer    ", "   ")).toEqual({
      ok: false,
      status: 403,
      detail: "Invalid API key",
    });
  });
});

describe("verifyTelegramSecret", () => {
  it("validates matching X-Telegram-Bot-Api-Secret-Token values", async () => {
    expect(await verifyTelegramSecret("tg-webhook-secret", "tg-webhook-secret")).toBe(
      true,
    );
    expect(
      await verifyTelegramSecret("tg-webhook-secret", "  tg-webhook-secret  "),
    ).toBe(true);
  });

  it("rejects missing, empty, unconfigured, or mismatching secrets", async () => {
    expect(await verifyTelegramSecret("wrong", "tg-webhook-secret")).toBe(false);
    expect(await verifyTelegramSecret("short", "much-longer-telegram-secret")).toBe(
      false,
    );
    expect(await verifyTelegramSecret("secreto-ñ-á", "tg-webhook-secret")).toBe(
      false,
    );
    expect(await verifyTelegramSecret(null, "tg-webhook-secret")).toBe(false);
    expect(await verifyTelegramSecret(undefined, "tg-webhook-secret")).toBe(false);
    expect(await verifyTelegramSecret("", "tg-webhook-secret")).toBe(false);
    expect(await verifyTelegramSecret("tg-webhook-secret", undefined)).toBe(false);
    expect(await verifyTelegramSecret("tg-webhook-secret", "   ")).toBe(false);
  });
});

describe("Env helpers (parseAllowedChatIds, isTelegramEnabled, isTelegramDryRun)", () => {
  it("parses valid positive, negative, and whitespace-padded chat IDs", () => {
    expect(parseAllowedChatIds(undefined).size).toBe(0);
    expect(parseAllowedChatIds("").size).toBe(0);
    expect(parseAllowedChatIds(" ,  , ").size).toBe(0);

    const parsed = parseAllowedChatIds(" 123456 , -1009876543210, +42 , 123456 ");
    expect(Array.from(parsed)).toEqual([123456, -1009876543210, 42]);
  });

  it("throws an Error on malformed or unsafe integer chat IDs", () => {
    expect(() => parseAllowedChatIds("abc")).toThrow(/Invalid chat ID/);
    expect(() => parseAllowedChatIds("123, 45.6")).toThrow(/Invalid chat ID/);
    expect(() => parseAllowedChatIds("123 456")).toThrow(/Invalid chat ID/);
    expect(() => parseAllowedChatIds("99999999999999999999")).toThrow(
      /Out-of-range chat ID/,
    );
  });

  it("evaluates isTelegramEnabled and isTelegramDryRun flags accurately", () => {
    expect(isTelegramEnabled({})).toBe(false);
    expect(isTelegramEnabled({ TELEGRAM_BOT_TOKEN: "   " })).toBe(false);
    expect(isTelegramEnabled({ TELEGRAM_BOT_TOKEN: "12345:ABCDEF" })).toBe(true);

    expect(isTelegramDryRun({})).toBe(false);
    expect(isTelegramDryRun({ TELEGRAM_DRY_RUN: "false" })).toBe(false);
    expect(isTelegramDryRun({ TELEGRAM_DRY_RUN: "0" })).toBe(false);
    expect(isTelegramDryRun({ TELEGRAM_DRY_RUN: "true" })).toBe(true);
    expect(isTelegramDryRun({ TELEGRAM_DRY_RUN: " TRUE " })).toBe(true);
    expect(isTelegramDryRun({ TELEGRAM_DRY_RUN: "1" })).toBe(true);
  });
});

describe("securityHeadersMiddleware & edge cache helpers", () => {
  it("attaches all Nginx SSL security headers to /api/health responses", async () => {
    const res = await SELF.fetch("https://meteo.example.com/api/health");
    expect(res.status).toBe(200);

    for (const [name, expectedValue] of Object.entries(SECURITY_HEADERS)) {
      expect(res.headers.get(name)).toBe(expectedValue);
    }

    const body = await res.json();
    expect(body).toEqual({
      status: "healthy",
      version: "1.0.0",
      database: "connected",
    });
  });

  it("caches GET 200 responses and supports purging via purgeEdgeCachePaths", async () => {
    let calls = 0;
    const url = "https://meteo.example.com/api/weather/current-cache-test";
    const req = new Request(url, { method: "GET" });

    const first = await withEdgeCache(req, undefined, 60, async () => {
      calls += 1;
      return Response.json({ calls });
    });
    expect(first.headers.get("Cache-Control")).toBe("no-store, max-age=0");
    expect(await first.json()).toEqual({ calls: 1 });

    const second = await withEdgeCache(req, undefined, 60, async () => {
      calls += 1;
      return Response.json({ calls });
    });
    expect(second.headers.get("Cache-Control")).toBe("no-store, max-age=0");
    expect(await second.json()).toEqual({ calls: 1 });

    await purgeEdgeCachePaths("https://meteo.example.com", [
      "/api/weather/current-cache-test",
    ]);

    const third = await withEdgeCache(req, undefined, 60, async () => {
      calls += 1;
      return Response.json({ calls });
    });
    expect(await third.json()).toEqual({ calls: 2 });
  });
});
