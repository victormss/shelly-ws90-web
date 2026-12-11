/**
 * Threshold alert validation, hysteresis evaluation, and Telegram dispatch for D1.
 * 1:1 parity with `weather-api/app/services/telegram/alerts.py`.
 */

import {
  isTelegramDryRun,
  isTelegramEnabled,
  parseAllowedChatIds,
  type Env,
  type WeatherIngestPayload,
} from "../types";
import { DEFAULT_TIMEZONE } from "../utils/time";
import {
  sanitizeTelegramError,
  TelegramAPIError,
  TelegramChatUnavailableError,
  TelegramClient,
} from "./client";
import {
  formatAlertNotification,
  METRIC_LABELS,
  METRIC_UNITS,
} from "./formatters";

export const ALERT_LIMITS: Record<string, readonly [number, number]> = {
  temperature: [-60.0, 60.0],
  wind_speed: [0.0, 500.0],
  humidity: [0.0, 100.0],
};

export const ALERT_HYSTERESIS: Record<string, number> = {
  temperature: 0.5,
  wind_speed: 2.0,
  humidity: 2.0,
};

export const MAX_ALERTS_PER_USER = 10;

const MAX_SQL_IN_PARAMS = 90;
const SPECIAL_NON_FINITE_RE = /^[+-]?(?:inf|infinity|nan)$/i;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;

interface ActiveAlertRow {
  id: number;
  chat_id: number;
  metric: string;
  operator: string;
  threshold: number;
  is_triggered: number;
  cooldown_minutes: number;
}

interface PendingAlertNotification {
  chatId: number;
  metric: string;
  operator: string;
  threshold: number;
  currentValue: number;
}

function chunkItems<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

/**
 * Return true when `metricValue` breaches `threshold` for the given operator (`"gte"` or `"lte"`).
 */
export function evaluateCondition(
  metricValue: number,
  operator: string,
  threshold: number,
): boolean {
  if (operator === "gte") {
    return metricValue >= threshold;
  }
  if (operator === "lte") {
    return metricValue <= threshold;
  }
  throw new Error(`Unsupported alert operator: ${JSON.stringify(operator)}`);
}

/**
 * Return true when a triggered alert has recovered past the hysteresis band.
 */
export function shouldResetTrigger(
  metricValue: number,
  operator: string,
  threshold: number,
  hysteresis: number,
): boolean {
  if (operator === "gte") {
    return metricValue <= threshold - hysteresis;
  }
  if (operator === "lte") {
    return metricValue >= threshold + hysteresis;
  }
  return false;
}

/**
 * Parse and validate a user-supplied threshold string against `ALERT_LIMITS`.
 * Supports dot and comma decimal separators (e.g. `"28.5"` or `"28,5"`) and throws Spanish errors.
 */
export function validateAlertThreshold(
  metric: string,
  rawValue: string,
): number {
  if (!(metric in ALERT_LIMITS)) {
    throw new Error("Variable meteorológica no válida.");
  }

  const normalized = rawValue.trim().replaceAll(",", ".");
  if (!normalized) {
    throw new Error("Introduce un valor numérico válido.");
  }

  if (SPECIAL_NON_FINITE_RE.test(normalized)) {
    throw new Error("El valor numérico debe ser finito.");
  }

  if (RADIX_PREFIX_RE.test(normalized)) {
    throw new Error(
      "El valor debe ser un número (por ejemplo, 28.5 o 28,5).",
    );
  }

  const value = Number(normalized);
  if (Number.isNaN(value)) {
    throw new Error(
      "El valor debe ser un número (por ejemplo, 28.5 o 28,5).",
    );
  }

  if (!Number.isFinite(value)) {
    throw new Error("El valor numérico debe ser finito.");
  }

  const [low, high] = ALERT_LIMITS[metric];
  if (value < low || value > high) {
    const label = (METRIC_LABELS[metric] ?? metric).toLowerCase();
    const unit = METRIC_UNITS[metric] ?? "";
    const suffix = unit ? ` ${unit}` : "";
    throw new Error(
      `El valor de ${label} debe estar entre ${low}${suffix} y ${high}${suffix}.`,
    );
  }

  return Object.is(value, -0) ? 0 : value;
}

/**
 * Extract non-null, finite alertable metrics from an ingested weather reading.
 */
export function extractPresentMetrics(
  data: WeatherIngestPayload,
): Record<string, number> {
  const present: Record<string, number> = {};
  for (const metric of Object.keys(ALERT_LIMITS) as Array<
    keyof Pick<WeatherIngestPayload, "temperature" | "wind_speed" | "humidity">
  >) {
    const value = data[metric];
    if (
      value !== null &&
      value !== undefined &&
      typeof value === "number" &&
      Number.isFinite(value)
    ) {
      present[metric] = value;
    }
  }
  return present;
}

async function selectActiveAlerts(
  db: D1Database,
  presentMetrics: Record<string, number>,
  allowedChatIds: Set<number>,
): Promise<ActiveAlertRow[]> {
  const metricKeys = Object.keys(presentMetrics);
  if (metricKeys.length === 0) {
    return [];
  }

  const metricPlaceholders = metricKeys.map((_, idx) => `?${idx + 1}`).join(", ");
  const bindValues: Array<string | number> = [...metricKeys];

  let allowFilterSql = "";
  if (allowedChatIds.size > 0 && allowedChatIds.size <= MAX_SQL_IN_PARAMS) {
    const sortedAllowed = Array.from(allowedChatIds).sort((a, b) => a - b);
    const startIdx = bindValues.length + 1;
    const allowPlaceholders = sortedAllowed
      .map((_, idx) => `?${startIdx + idx}`)
      .join(", ");
    allowFilterSql = ` AND u.chat_id IN (${allowPlaceholders})`;
    bindValues.push(...sortedAllowed);
  }

  const sql = `
    SELECT a.id, a.chat_id, a.metric, a.operator, a.threshold,
           a.is_triggered, a.cooldown_minutes
    FROM telegram_alerts a
    JOIN telegram_users u ON u.chat_id = a.chat_id
    WHERE u.is_active = 1
      AND a.enabled = 1
      AND a.metric IN (${metricPlaceholders})${allowFilterSql}
  `;

  const result = await db
    .prepare(sql)
    .bind(...bindValues)
    .all<ActiveAlertRow>();
  const rows = result.results ?? [];

  if (allowedChatIds.size > 0) {
    return rows.filter((row) => allowedChatIds.has(Number(row.chat_id)));
  }
  return rows;
}

async function claimAndResetAlerts(
  db: D1Database,
  presentMetrics: Record<string, number>,
  recordedAtMs: number,
  allowedChatIds: Set<number>,
): Promise<PendingAlertNotification[]> {
  const rows = await selectActiveAlerts(db, presentMetrics, allowedChatIds);
  if (rows.length === 0) {
    return [];
  }

  const notifications: PendingAlertNotification[] = [];
  const resetIds: number[] = [];
  const updatedAtMs = Date.now();

  for (const row of rows) {
    const metricVal = presentMetrics[row.metric];
    if (metricVal === undefined) {
      continue;
    }

    const threshold = Number(row.threshold);
    if (Boolean(row.is_triggered)) {
      const hysteresis = ALERT_HYSTERESIS[row.metric];
      if (
        hysteresis !== undefined &&
        shouldResetTrigger(metricVal, row.operator, threshold, hysteresis)
      ) {
        resetIds.push(Number(row.id));
      }
      continue;
    }

    if (!evaluateCondition(metricVal, row.operator, threshold)) {
      continue;
    }

    const cooldownMinutes = Number(row.cooldown_minutes);
    const cutoffMs = recordedAtMs - cooldownMinutes * 60_000;
    const claimed = await db
      .prepare(
        `
        UPDATE telegram_alerts
        SET is_triggered = 1,
            last_triggered_at = ?1,
            updated_at = ?2
        WHERE id = ?3
          AND is_triggered = 0
          AND (last_triggered_at IS NULL OR last_triggered_at <= ?4)
        RETURNING id
      `,
      )
      .bind(recordedAtMs, updatedAtMs, Number(row.id), cutoffMs)
      .first<{ id: number }>();

    if (claimed !== null) {
      notifications.push({
        chatId: Number(row.chat_id),
        metric: row.metric,
        operator: row.operator,
        threshold,
        currentValue: metricVal,
      });
    }
  }

  if (resetIds.length > 0) {
    const resetStatements = chunkItems(resetIds, MAX_SQL_IN_PARAMS).map(
      (chunk) => {
        const placeholders = chunk.map((_, idx) => `?${idx + 2}`).join(", ");
        return db
          .prepare(
            `
            UPDATE telegram_alerts
            SET is_triggered = 0,
                updated_at = ?1
            WHERE id IN (${placeholders})
              AND is_triggered = 1
          `,
          )
          .bind(updatedAtMs, ...chunk);
      },
    );
    await db.batch(resetStatements);
  }

  return notifications;
}

async function deactivateUnavailableChats(
  db: D1Database,
  chatIds: Set<number>,
): Promise<void> {
  if (chatIds.size === 0) {
    return;
  }

  const updatedAtMs = Date.now();
  const statements = chunkItems(Array.from(chatIds), MAX_SQL_IN_PARAMS).map(
    (chunk) => {
      const placeholders = chunk.map((_, idx) => `?${idx + 2}`).join(", ");
      return db
        .prepare(
          `
          UPDATE telegram_users
          SET is_active = 0,
              updated_at = ?1
          WHERE chat_id IN (${placeholders})
        `,
        )
        .bind(updatedAtMs, ...chunk);
    },
  );
  await db.batch(statements);
}

async function dispatchAlertNotifications(
  env: Env,
  notifications: ReadonlyArray<PendingAlertNotification>,
  recordedAtMs: number,
  tzName: string,
  client: TelegramClient,
): Promise<void> {
  const unavailableChats = new Set<number>();

  for (const item of notifications) {
    const textMsg = formatAlertNotification(
      item.metric,
      item.operator,
      item.threshold,
      item.currentValue,
      recordedAtMs,
      tzName,
    );
    try {
      await client.sendMessage(item.chatId, textMsg);
    } catch (err) {
      if (err instanceof TelegramChatUnavailableError) {
        unavailableChats.add(item.chatId);
      } else {
        const rawErr =
          err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        console.warn(
          JSON.stringify({
            event: "telegram_alert_send_failed",
            chat_id: item.chatId,
            error: sanitizeTelegramError(rawErr, env.TELEGRAM_BOT_TOKEN),
          }),
        );
      }
    }
  }

  await deactivateUnavailableChats(env.DB, unavailableChats);
}

/**
 * Evaluate active threshold alerts for an ingested weather reading and send Telegram notifications.
 * Respects `TELEGRAM_DRY_RUN` by claiming/resetting DB state while skipping outbound `sendMessage` calls.
 */
export async function evaluateAlertsForReading(
  env: Env,
  data: WeatherIngestPayload,
  recordedAtMs: number,
  clientOverride?: TelegramClient,
): Promise<void> {
  if (!clientOverride && !isTelegramEnabled(env)) {
    return;
  }

  const presentMetrics = extractPresentMetrics(data);
  if (Object.keys(presentMetrics).length === 0) {
    return;
  }

  try {
    const allowedChatIds = parseAllowedChatIds(env.TELEGRAM_ALLOWED_CHAT_IDS);
    const notifications = await claimAndResetAlerts(
      env.DB,
      presentMetrics,
      recordedAtMs,
      allowedChatIds,
    );
    if (notifications.length === 0) {
      return;
    }

    if (isTelegramDryRun(env)) {
      console.info(
        JSON.stringify({
          event: "telegram_alerts_dry_run",
          count: notifications.length,
        }),
      );
      return;
    }

    const activeClient =
      clientOverride ??
      new TelegramClient((env.TELEGRAM_BOT_TOKEN ?? "").trim());
    const tzName = env.TZ?.trim() || DEFAULT_TIMEZONE;

    await dispatchAlertNotifications(
      env,
      notifications,
      recordedAtMs,
      tzName,
      activeClient,
    );
  } catch (err) {
    const rawErr =
      err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    console.error(
      JSON.stringify({
        event: "telegram_alerts_evaluation_error",
        error: sanitizeTelegramError(rawErr, env.TELEGRAM_BOT_TOKEN),
      }),
    );
  }
}
