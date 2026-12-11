/**
 * Scheduled daily weather summary dispatcher for Cloudflare D1 and Cron Triggers.
 * 1:1 parity with `weather-api/app/services/telegram/scheduler.py`.
 */

import { fetchTodaySummary } from "../services/weatherQueries";
import {
  isTelegramDryRun,
  isTelegramEnabled,
  parseAllowedChatIds,
  type Env,
} from "../types";
import {
  computeDueWindow,
  dayMatchesMode,
  DEFAULT_TIMEZONE,
} from "../utils/time";
import {
  sanitizeTelegramError,
  TelegramChatUnavailableError,
  TelegramClient,
} from "./client";
import { formatScheduledReport } from "./formatters";

export const MAX_SCHEDULES_PER_USER = 5;
export const SCHEDULE_WINDOW_MINUTES = 15;

const MAX_SQL_IN_PARAMS = 90;
const DAYS_MODES = ["daily", "weekdays", "weekends"] as const;

interface ClaimedScheduleRow {
  id: number;
  chat_id: number;
  notify_time: string;
}

function chunkItems<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

async function deactivateUnavailableChats(
  db: D1Database,
  chatIds: Set<number>,
  updatedAtMs: number,
): Promise<void> {
  if (chatIds.size === 0) {
    return;
  }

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

async function claimDueAndFetchReport(
  db: D1Database,
  currentMs: number,
  tzName: string,
  allowedChatIds: Set<number>,
): Promise<{ chatIds: number[]; reportText: string | null }> {
  const { localDate, windowStart, nowTime } = computeDueWindow(
    currentMs,
    SCHEDULE_WINDOW_MINUTES,
    tzName,
  );
  const matchingModes = DAYS_MODES.filter((mode) =>
    dayMatchesMode(currentMs, mode, tzName),
  );
  if (matchingModes.length === 0) {
    return { chatIds: [], reportText: null };
  }

  const updatedAtMs = Date.now();
  const bindValues: Array<string | number> = [
    localDate,
    updatedAtMs,
    nowTime,
    windowStart,
    ...matchingModes,
  ];

  const modePlaceholders = matchingModes
    .map((_, idx) => `?${5 + idx}`)
    .join(", ");

  let allowFilterSql = "";
  if (allowedChatIds.size > 0 && allowedChatIds.size <= MAX_SQL_IN_PARAMS) {
    const sortedAllowed = Array.from(allowedChatIds).sort((a, b) => a - b);
    const startIdx = bindValues.length + 1;
    const allowPlaceholders = sortedAllowed
      .map((_, idx) => `?${startIdx + idx}`)
      .join(", ");
    allowFilterSql = ` AND chat_id IN (${allowPlaceholders})`;
    bindValues.push(...sortedAllowed);
  }

  const claimSql = `
    UPDATE telegram_schedules
    SET last_sent_date = ?1,
        updated_at = ?2
    WHERE enabled = 1
      AND chat_id IN (SELECT chat_id FROM telegram_users WHERE is_active = 1)
      AND (last_sent_date IS NULL OR last_sent_date < ?1)
      AND notify_time <= ?3
      AND notify_time >= ?4
      AND days_mode IN (${modePlaceholders})${allowFilterSql}
    RETURNING id, chat_id, notify_time
  `;

  const claimRes = await db
    .prepare(claimSql)
    .bind(...bindValues)
    .all<ClaimedScheduleRow>();
  let claimedRows = claimRes.results ?? [];

  if (allowedChatIds.size > 0) {
    claimedRows = claimedRows.filter((row) =>
      allowedChatIds.has(Number(row.chat_id)),
    );
  }
  if (claimedRows.length === 0) {
    return { chatIds: [], reportText: null };
  }

  const summary = await fetchTodaySummary(db, tzName, currentMs);
  const reportText = formatScheduledReport(summary.current, summary, tzName);
  const chatIds = claimedRows.map((row) => Number(row.chat_id));

  return { chatIds, reportText };
}

async function dispatchScheduledReport(
  env: Env,
  chatIds: ReadonlyArray<number>,
  reportText: string,
  client: TelegramClient,
  updatedAtMs: number,
): Promise<void> {
  const unavailableChats = new Set<number>();

  for (const chatId of chatIds) {
    try {
      await client.sendMessage(chatId, reportText);
    } catch (err) {
      if (err instanceof TelegramChatUnavailableError) {
        unavailableChats.add(chatId);
      } else {
        const rawErr =
          err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        console.warn(
          JSON.stringify({
            event: "telegram_schedule_send_failed",
            chat_id: chatId,
            error: sanitizeTelegramError(rawErr, env.TELEGRAM_BOT_TOKEN),
          }),
        );
      }
    }
  }

  await deactivateUnavailableChats(env.DB, unavailableChats, updatedAtMs);
}

/**
 * Claim due scheduled daily reports, send them via Telegram, and return the claimed count.
 * Respects `TELEGRAM_DRY_RUN` by claiming schedules in DB while skipping `sendMessage` calls.
 */
export async function processDueSchedules(
  env: Env,
  nowMs?: number,
  clientOverride?: TelegramClient,
): Promise<number> {
  if (!clientOverride && !isTelegramEnabled(env)) {
    return 0;
  }

  const currentMs = nowMs ?? Date.now();
  const tzName = env.TZ?.trim() || DEFAULT_TIMEZONE;
  const allowedChatIds = parseAllowedChatIds(env.TELEGRAM_ALLOWED_CHAT_IDS);

  const { chatIds, reportText } = await claimDueAndFetchReport(
    env.DB,
    currentMs,
    tzName,
    allowedChatIds,
  );
  if (chatIds.length === 0 || reportText === null) {
    return 0;
  }

  if (isTelegramDryRun(env)) {
    console.info(
      JSON.stringify({
        event: "telegram_schedules_dry_run",
        count: chatIds.length,
      }),
    );
    return chatIds.length;
  }

  const activeClient =
    clientOverride ??
    new TelegramClient((env.TELEGRAM_BOT_TOKEN ?? "").trim());

  await dispatchScheduledReport(
    env,
    chatIds,
    reportText,
    activeClient,
    currentMs,
  );

  return chatIds.length;
}
