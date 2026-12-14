/**
 * Shared TypeScript interfaces, Cloudflare Worker bindings, and environment helpers.
 */

export const PERIOD_TYPES = [
  "daily",
  "weekly",
  "monthly",
  "yearly",
  "all_time",
] as const;

export type PeriodType = (typeof PERIOD_TYPES)[number];

export const COMPARE_HISTORY_RANGES = [
  "1h",
  "6h",
  "12h",
  "24h",
  "7d",
  "30d",
] as const;

export type CompareHistoryRange = (typeof COMPARE_HISTORY_RANGES)[number];

/**
 * Validated weather reading payload sent by Home Assistant (`POST /api/weather/ingest`).
 */
export interface WeatherIngestPayload {
  temperature?: number | null;
  humidity?: number | null;
  pressure?: number | null;
  wind_speed?: number | null;
  wind_direction?: number | null;
  wind_gust?: number | null;
  rain?: number | null;
  uv_index?: number | null;
  illuminance?: number | null;
}

/**
 * Public weather reading JSON shape (`WeatherResponse` in `schemas.py`).
 */
export interface WeatherResponsePayload {
  time: string;
  temperature: number | null;
  humidity: number | null;
  pressure: number | null;
  wind_speed: number | null;
  wind_direction: number | null;
  wind_gust: number | null;
  rain: number | null;
  uv_index: number | null;
  illuminance: number | null;
}

/**
 * Aggregated hourly/daily statistics JSON shape (`WeatherStatsResponse` in `schemas.py`).
 */
export interface WeatherStatsResponsePayload {
  bucket: string;
  avg_temp: number | null;
  min_temp: number | null;
  max_temp: number | null;
  avg_humidity: number | null;
  min_humidity: number | null;
  max_humidity: number | null;
  avg_pressure: number | null;
  avg_wind_speed: number | null;
  max_wind_speed: number | null;
  max_wind_gust: number | null;
  total_rain: number | null;
  max_uv_index: number | null;
  avg_illuminance: number | null;
  sample_count: number;
}

/**
 * Single historical record value with ISO-8601 timestamp (`RecordEntry` in `schemas.py`).
 */
export interface RecordEntryPayload {
  value: number;
  recorded_at: string;
}

/**
 * Historical records for a single period (`WeatherPeriodRecordsResponse` in `schemas.py`).
 */
export interface WeatherPeriodRecordsPayload {
  period_type: PeriodType;
  period_key: string;
  records: Record<string, RecordEntryPayload>;
  available_keys: string[];
}

/**
 * Summary of current records across all 5 periods (`WeatherRecordsSummaryResponse` in `schemas.py`).
 */
export interface WeatherRecordsSummaryPayload {
  timezone: string;
  daily: WeatherPeriodRecordsPayload;
  weekly: WeatherPeriodRecordsPayload;
  monthly: WeatherPeriodRecordsPayload;
  yearly: WeatherPeriodRecordsPayload;
  all_time: WeatherPeriodRecordsPayload;
}

/**
 * Combined current weather + today's daily records consumed by Telegram `/hoy` and scheduled reports.
 */
export interface TodaySummaryPayload {
  current: WeatherResponsePayload | null;
  daily: WeatherPeriodRecordsPayload;
}

/**
 * Intraday historical weather series paired with the previous day's series (`offset_hours = 24`).
 */
export interface WeatherHistoryComparePayload {
  range: CompareHistoryRange;
  offset_hours: number;
  current: WeatherResponsePayload[];
  previous: WeatherResponsePayload[];
}

/**
 * Callback invoked via `ctx.waitUntil(...)` after a successful reading ingestion.
 */
export type IngestAlertHook = (
  env: Env,
  data: WeatherIngestPayload,
  recordedAtMs: number,
) => Promise<void>;

/**
 * Cloudflare Workers native Rate Limiting binding contract.
 */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * Environment bindings and configuration variables injected into the Worker.
 */
export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  API_LIMITER?: RateLimiter;
  INGEST_LIMITER?: RateLimiter;
  TELEGRAM_LIMITER?: RateLimiter;
  API_SECRET_KEY?: string;
  APP_NAME?: string;
  APP_VERSION?: string;
  TZ?: string;
  ALLOWED_ORIGINS?: string;
  RETENTION_DAYS?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_BOT_USERNAME?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_WEBHOOK_URL?: string;
  TELEGRAM_ALLOWED_CHAT_IDS?: string;
  TELEGRAM_DRY_RUN?: string;
}

const CHAT_ID_PATTERN = /^[+-]?[0-9]+$/;

/**
 * Return true when a non-empty Telegram bot token is configured.
 */
export function isTelegramEnabled(env: Pick<Env, "TELEGRAM_BOT_TOKEN">): boolean {
  return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_BOT_TOKEN.trim().length > 0);
}

/**
 * Return true when outgoing Telegram alerts/scheduled notifications should run in dry-run mode.
 */
export function isTelegramDryRun(env: Pick<Env, "TELEGRAM_DRY_RUN">): boolean {
  const normalized = env.TELEGRAM_DRY_RUN?.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

/**
 * Parse and validate a comma-separated list of allowed Telegram chat IDs.
 * Mirrors `_parse_chat_ids` in `weather-api/app/config.py`, throwing an Error on invalid tokens.
 */
export function parseAllowedChatIds(raw?: string): Set<number> {
  const chatIds = new Set<number>();
  if (!raw) {
    return chatIds;
  }

  for (const rawToken of raw.split(",")) {
    const token = rawToken.trim();
    if (!token) {
      continue;
    }
    if (!CHAT_ID_PATTERN.test(token)) {
      throw new Error(`Invalid chat ID in TELEGRAM_ALLOWED_CHAT_IDS: ${JSON.stringify(token)}`);
    }
    const parsed = Number(token);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`Out-of-range chat ID in TELEGRAM_ALLOWED_CHAT_IDS: ${JSON.stringify(token)}`);
    }
    chatIds.add(parsed);
  }

  return chatIds;
}
