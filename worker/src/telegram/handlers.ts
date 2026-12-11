/**
 * Telegram webhook update router, commands, inline callbacks, and state flows for D1.
 * 1:1 parity with `weather-api/app/services/telegram/handlers.py`.
 */

import {
  fetchCurrentWeather,
  fetchPeriodRecords,
  fetchTodaySummary,
} from "../services/weatherQueries";
import {
  PERIOD_TYPES,
  parseAllowedChatIds,
  type Env,
  type PeriodType,
} from "../types";
import { DEFAULT_TIMEZONE } from "../utils/time";
import {
  ALERT_LIMITS,
  MAX_ALERTS_PER_USER,
  validateAlertThreshold,
} from "./alerts";
import {
  sanitizeTelegramError,
  TelegramAPIError,
  TelegramChatUnavailableError,
  TelegramClient,
  type InlineKeyboardMarkup,
  type TelegramBotCommand,
} from "./client";
import {
  alertMetricKeyboard,
  alertOperatorKeyboard,
  alertPresetsKeyboard,
  alertsListKeyboard,
  backToMenuKeyboard,
  cancelKeyboard,
  DAYS_MODE_LABELS,
  escapeHtml,
  formatAlertsList,
  formatCurrentWeather,
  formatRecords,
  formatSchedulesList,
  formatTodaySummary,
  formatWelcome,
  mainMenuKeyboard,
  METRIC_LABELS,
  METRIC_UNITS,
  OPERATOR_LABELS,
  recordsPeriodKeyboard,
  scheduleDaysKeyboard,
  scheduleHourKeyboard,
  scheduleMinuteKeyboard,
  schedulesListKeyboard,
  type AlertItem,
  type ScheduleItem,
} from "./formatters";
import { MAX_SCHEDULES_PER_USER } from "./scheduler";

export const STATE_TTL_MINUTES = 15;
export const SCHEDULE_TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export const BOT_COMMANDS: ReadonlyArray<TelegramBotCommand> = [
  { command: "menu", description: "Abrir el menú principal" },
  { command: "tiempo", description: "Consultar el tiempo actual" },
  { command: "hoy", description: "Resumen meteorológico de hoy" },
  { command: "records", description: "Ver récords históricos" },
  { command: "alertas", description: "Gestionar alertas por umbral" },
  { command: "avisos", description: "Gestionar avisos diarios" },
  { command: "cancelar", description: "Cancelar la operación en curso" },
  { command: "ayuda", description: "Mostrar ayuda y comandos" },
];

const POSITIVE_ASCII_DIGITS_RE = /^[0-9]+$/;
const HOUR_OR_MINUTE_RE = /^[0-9]{1,2}$/;

interface UserStateRow {
  chat_state: string | null;
  chat_state_data: string | null;
  state_updated_at: number | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Parse a positive safe integer ID from an ASCII digit string or return `null`.
 */
export function parsePositiveInt(raw: string): number | null {
  if (!raw || !POSITIVE_ASCII_DIGITS_RE.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseStateData(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      return parsed;
    }
  } catch {
    // Ignore malformed persisted state JSON
  }
  return {};
}

async function deactivateChat(
  db: D1Database,
  chatId: number,
  nowMs: number,
): Promise<void> {
  await db
    .prepare(
      `
      UPDATE telegram_users
      SET is_active = 0,
          updated_at = ?1
      WHERE chat_id = ?2
    `,
    )
    .bind(nowMs, chatId)
    .run();
}

async function safeSend(
  env: Env,
  client: TelegramClient,
  chatId: number,
  textMsg: string,
  replyMarkup?: InlineKeyboardMarkup | null,
  nowMs: number = Date.now(),
): Promise<void> {
  try {
    await client.sendMessage(chatId, textMsg, replyMarkup);
  } catch (err) {
    if (err instanceof TelegramChatUnavailableError) {
      await deactivateChat(env.DB, chatId, nowMs);
      return;
    }
    const rawErr =
      err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    console.warn(
      JSON.stringify({
        event: "telegram_send_message_failed",
        chat_id: chatId,
        error: sanitizeTelegramError(rawErr, env.TELEGRAM_BOT_TOKEN),
      }),
    );
  }
}

async function safeEdit(
  env: Env,
  client: TelegramClient,
  chatId: number,
  messageId: number,
  textMsg: string,
  replyMarkup?: InlineKeyboardMarkup | null,
  nowMs: number = Date.now(),
): Promise<void> {
  try {
    await client.editMessageText(chatId, messageId, textMsg, replyMarkup);
  } catch (err) {
    if (err instanceof TelegramChatUnavailableError) {
      await deactivateChat(env.DB, chatId, nowMs);
      return;
    }
    if (
      err instanceof TelegramAPIError &&
      err.message.toLowerCase().includes("message is not modified")
    ) {
      return;
    }
    const rawErr =
      err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    console.warn(
      JSON.stringify({
        event: "telegram_edit_message_failed",
        chat_id: chatId,
        error: sanitizeTelegramError(rawErr, env.TELEGRAM_BOT_TOKEN),
      }),
    );
  }
}

async function safeAnswer(
  env: Env,
  client: TelegramClient,
  callbackQueryId: string,
  textMsg?: string | null,
  showAlert: boolean = false,
): Promise<void> {
  try {
    await client.answerCallbackQuery(callbackQueryId, textMsg, showAlert);
  } catch (err) {
    const rawErr =
      err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    console.debug(
      JSON.stringify({
        event: "telegram_answer_callback_failed",
        error: sanitizeTelegramError(rawErr, env.TELEGRAM_BOT_TOKEN),
      }),
    );
  }
}

async function upsertUser(
  db: D1Database,
  chatId: number,
  fromUser: Record<string, unknown>,
  nowMs: number,
): Promise<{
  chatState: string | null;
  stateData: Record<string, unknown>;
  stateUpdatedAt: number | null;
}> {
  const username =
    typeof fromUser.username === "string" ? fromUser.username : null;
  const firstName =
    typeof fromUser.first_name === "string" ? fromUser.first_name : null;

  const row = await db
    .prepare(
      `
      INSERT INTO telegram_users (
        chat_id, username, first_name, is_active, created_at, updated_at
      )
      VALUES (?1, ?2, ?3, 1, ?4, ?4)
      ON CONFLICT (chat_id) DO UPDATE
      SET username = excluded.username,
          first_name = excluded.first_name,
          is_active = 1,
          updated_at = excluded.updated_at
      RETURNING chat_state, chat_state_data, state_updated_at
    `,
    )
    .bind(chatId, username, firstName, nowMs)
    .first<UserStateRow>();

  return {
    chatState: row?.chat_state ?? null,
    stateData: parseStateData(row?.chat_state_data),
    stateUpdatedAt:
      row?.state_updated_at !== null && row?.state_updated_at !== undefined
        ? Number(row.state_updated_at)
        : null,
  };
}

async function clearState(
  db: D1Database,
  chatId: number,
  nowMs: number,
): Promise<void> {
  await db
    .prepare(
      `
      UPDATE telegram_users
      SET chat_state = NULL,
          chat_state_data = NULL,
          state_updated_at = NULL,
          updated_at = ?1
      WHERE chat_id = ?2
    `,
    )
    .bind(nowMs, chatId)
    .run();
}

async function setState(
  db: D1Database,
  chatId: number,
  state: string,
  stateData: Record<string, unknown>,
  nowMs: number,
): Promise<void> {
  await db
    .prepare(
      `
      UPDATE telegram_users
      SET chat_state = ?1,
          chat_state_data = ?2,
          state_updated_at = ?3,
          updated_at = ?3
      WHERE chat_id = ?4
    `,
    )
    .bind(state, JSON.stringify(stateData), nowMs, chatId)
    .run();
}

async function listAlerts(
  db: D1Database,
  chatId: number,
): Promise<AlertItem[]> {
  const res = await db
    .prepare(
      `
      SELECT id, metric, operator, threshold, enabled
      FROM telegram_alerts
      WHERE chat_id = ?1
      ORDER BY id ASC
    `,
    )
    .bind(chatId)
    .all<AlertItem>();
  return res.results ?? [];
}

async function listSchedules(
  db: D1Database,
  chatId: number,
): Promise<ScheduleItem[]> {
  const res = await db
    .prepare(
      `
      SELECT id, notify_time, days_mode, enabled
      FROM telegram_schedules
      WHERE chat_id = ?1
      ORDER BY notify_time ASC, id ASC
    `,
    )
    .bind(chatId)
    .all<ScheduleItem>();
  return res.results ?? [];
}

async function createAlertTx(
  db: D1Database,
  chatId: number,
  metric: string,
  operator: string,
  threshold: number,
  nowMs: number,
): Promise<{ created: boolean; alerts: AlertItem[] }> {
  const stmtInsert = db
    .prepare(
      `
      INSERT INTO telegram_alerts (
        chat_id, metric, operator, threshold,
        enabled, is_triggered, cooldown_minutes, created_at, updated_at
      )
      SELECT ?1, ?2, ?3, ?4, 1, 0, 60, ?5, ?5
      WHERE (SELECT COUNT(*) FROM telegram_alerts WHERE chat_id = ?1) < ?6
      RETURNING id
    `,
    )
    .bind(chatId, metric, operator, threshold, nowMs, MAX_ALERTS_PER_USER);

  const stmtClearState = db
    .prepare(
      `
      UPDATE telegram_users
      SET chat_state = NULL,
          chat_state_data = NULL,
          state_updated_at = NULL,
          updated_at = ?1
      WHERE chat_id = ?2
    `,
    )
    .bind(nowMs, chatId);

  const stmtList = db
    .prepare(
      `
      SELECT id, metric, operator, threshold, enabled
      FROM telegram_alerts
      WHERE chat_id = ?1
      ORDER BY id ASC
    `,
    )
    .bind(chatId);

  const [insertRes, , listRes] = await db.batch([
    stmtInsert,
    stmtClearState,
    stmtList,
  ]);
  const created = (insertRes.results?.length ?? 0) > 0;
  const alerts = (listRes.results ?? []) as AlertItem[];
  return { created, alerts };
}

async function mutateAlertTx(
  db: D1Database,
  chatId: number,
  alertId: number,
  del: boolean,
  nowMs: number,
): Promise<{ found: boolean; alerts: AlertItem[] }> {
  const stmtMutate = del
    ? db
        .prepare(
          `
          DELETE FROM telegram_alerts
          WHERE id = ?1 AND chat_id = ?2
          RETURNING id
        `,
        )
        .bind(alertId, chatId)
    : db
        .prepare(
          `
          UPDATE telegram_alerts
          SET enabled = CASE WHEN enabled = 1 THEN 0 ELSE 1 END,
              is_triggered = 0,
              updated_at = ?1
          WHERE id = ?2 AND chat_id = ?3
          RETURNING id
        `,
        )
        .bind(nowMs, alertId, chatId);

  const stmtList = db
    .prepare(
      `
      SELECT id, metric, operator, threshold, enabled
      FROM telegram_alerts
      WHERE chat_id = ?1
      ORDER BY id ASC
    `,
    )
    .bind(chatId);

  const [mutateRes, listRes] = await db.batch([stmtMutate, stmtList]);
  const found = (mutateRes.results?.length ?? 0) > 0;
  const alerts = (listRes.results ?? []) as AlertItem[];
  return { found, alerts };
}

async function createScheduleTx(
  db: D1Database,
  chatId: number,
  notifyTime: string,
  daysMode: string,
  nowMs: number,
): Promise<{
  status: "created" | "duplicate" | "limit";
  schedules: ScheduleItem[];
}> {
  const stmtCount = db
    .prepare(
      `
      SELECT COUNT(*) AS cnt
      FROM telegram_schedules
      WHERE chat_id = ?1
    `,
    )
    .bind(chatId);

  const stmtInsert = db
    .prepare(
      `
      INSERT INTO telegram_schedules (
        chat_id, notify_time, days_mode, enabled, created_at, updated_at
      )
      SELECT ?1, ?2, ?3, 1, ?4, ?4
      WHERE (SELECT COUNT(*) FROM telegram_schedules WHERE chat_id = ?1) < ?5
      ON CONFLICT (chat_id, notify_time, days_mode) DO NOTHING
      RETURNING id
    `,
    )
    .bind(chatId, notifyTime, daysMode, nowMs, MAX_SCHEDULES_PER_USER);

  const stmtClearState = db
    .prepare(
      `
      UPDATE telegram_users
      SET chat_state = NULL,
          chat_state_data = NULL,
          state_updated_at = NULL,
          updated_at = ?1
      WHERE chat_id = ?2
    `,
    )
    .bind(nowMs, chatId);

  const stmtList = db
    .prepare(
      `
      SELECT id, notify_time, days_mode, enabled
      FROM telegram_schedules
      WHERE chat_id = ?1
      ORDER BY notify_time ASC, id ASC
    `,
    )
    .bind(chatId);

  const [countRes, insertRes, , listRes] = await db.batch([
    stmtCount,
    stmtInsert,
    stmtClearState,
    stmtList,
  ]);

  const countRow = (countRes.results?.[0] ?? { cnt: 0 }) as { cnt: number };
  const existingCount = Number(countRow.cnt ?? 0);
  const inserted = (insertRes.results?.length ?? 0) > 0;
  const schedules = (listRes.results ?? []) as ScheduleItem[];

  if (inserted) {
    return { status: "created", schedules };
  }
  if (existingCount >= MAX_SCHEDULES_PER_USER) {
    return { status: "limit", schedules };
  }
  return { status: "duplicate", schedules };
}

async function mutateScheduleTx(
  db: D1Database,
  chatId: number,
  scheduleId: number,
  del: boolean,
  nowMs: number,
): Promise<{ found: boolean; schedules: ScheduleItem[] }> {
  const stmtMutate = del
    ? db
        .prepare(
          `
          DELETE FROM telegram_schedules
          WHERE id = ?1 AND chat_id = ?2
          RETURNING id
        `,
        )
        .bind(scheduleId, chatId)
    : db
        .prepare(
          `
          UPDATE telegram_schedules
          SET enabled = CASE WHEN enabled = 1 THEN 0 ELSE 1 END,
              updated_at = ?1
          WHERE id = ?2 AND chat_id = ?3
          RETURNING id
        `,
        )
        .bind(nowMs, scheduleId, chatId);

  const stmtList = db
    .prepare(
      `
      SELECT id, notify_time, days_mode, enabled
      FROM telegram_schedules
      WHERE chat_id = ?1
      ORDER BY notify_time ASC, id ASC
    `,
    )
    .bind(chatId);

  const [mutateRes, listRes] = await db.batch([stmtMutate, stmtList]);
  const found = (mutateRes.results?.length ?? 0) > 0;
  const schedules = (listRes.results ?? []) as ScheduleItem[];
  return { found, schedules };
}

async function handleManagementCommand(
  env: Env,
  chatId: number,
  cmd: string,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  if (cmd === "/alertas") {
    const alerts = await listAlerts(env.DB, chatId);
    await safeSend(
      env,
      client,
      chatId,
      formatAlertsList(alerts),
      alertsListKeyboard(alerts),
      nowMs,
    );
    return;
  }

  if (cmd === "/avisos") {
    const schedules = await listSchedules(env.DB, chatId);
    await safeSend(
      env,
      client,
      chatId,
      formatSchedulesList(schedules),
      schedulesListKeyboard(schedules),
      nowMs,
    );
    return;
  }

  if (cmd === "/programar") {
    const schedules = await listSchedules(env.DB, chatId);
    if (schedules.length >= MAX_SCHEDULES_PER_USER) {
      await safeSend(
        env,
        client,
        chatId,
        `⚠️ Has alcanzado el límite de <b>${MAX_SCHEDULES_PER_USER}</b> avisos diarios.\n\n` +
          formatSchedulesList(schedules),
        schedulesListKeyboard(schedules),
        nowMs,
      );
      return;
    }
    await safeSend(
      env,
      client,
      chatId,
      "⏰ <b>Nuevo aviso diario</b>\n\nElige la hora de envío:",
      scheduleHourKeyboard(),
      nowMs,
    );
    return;
  }

  await safeSend(
    env,
    client,
    chatId,
    "❓ Comando no reconocido. Usa /ayuda o /menu para ver las opciones disponibles.",
    mainMenuKeyboard(),
    nowMs,
  );
}

async function handleCommand(
  env: Env,
  chatId: number,
  firstName: string | null,
  rawText: string,
  tzName: string,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  await clearState(env.DB, chatId, nowMs);
  const firstToken = rawText.split(/\s+/)[0] ?? "";
  const cmd = (firstToken.split("@")[0] ?? "").toLowerCase();

  if (cmd === "/start" || cmd === "/ayuda") {
    await safeSend(
      env,
      client,
      chatId,
      formatWelcome(firstName),
      mainMenuKeyboard(),
      nowMs,
    );
    return;
  }

  if (cmd === "/menu") {
    await safeSend(
      env,
      client,
      chatId,
      "📱 <b>Menú principal</b>\nSelecciona una opción:",
      mainMenuKeyboard(),
      nowMs,
    );
    return;
  }

  if (cmd === "/cancelar") {
    await safeSend(
      env,
      client,
      chatId,
      "❌ Operación cancelada.",
      mainMenuKeyboard(),
      nowMs,
    );
    return;
  }

  if (cmd === "/tiempo") {
    const reading = await fetchCurrentWeather(env.DB);
    await safeSend(
      env,
      client,
      chatId,
      formatCurrentWeather(reading, tzName),
      backToMenuKeyboard(),
      nowMs,
    );
    return;
  }

  if (cmd === "/hoy" || cmd === "/resumen") {
    const summary = await fetchTodaySummary(env.DB, tzName, nowMs);
    await safeSend(
      env,
      client,
      chatId,
      formatTodaySummary(summary, tzName),
      backToMenuKeyboard(),
      nowMs,
    );
    return;
  }

  if (cmd === "/records") {
    const records = await fetchPeriodRecords(
      env.DB,
      "daily",
      tzName,
      null,
      nowMs,
    );
    await safeSend(
      env,
      client,
      chatId,
      formatRecords(records, tzName),
      recordsPeriodKeyboard("daily"),
      nowMs,
    );
    return;
  }

  await handleManagementCommand(env, chatId, cmd, client, nowMs);
}

async function handleAwaitingAlertValue(
  env: Env,
  chatId: number,
  rawText: string,
  stateData: Record<string, unknown>,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const metric = stateData.metric;
  const operator = stateData.operator;

  if (
    typeof metric !== "string" ||
    !hasOwn(ALERT_LIMITS, metric) ||
    (operator !== "gte" && operator !== "lte")
  ) {
    await clearState(env.DB, chatId, nowMs);
    await safeSend(
      env,
      client,
      chatId,
      "⚠️ Estado de alerta inválido.",
      mainMenuKeyboard(),
      nowMs,
    );
    return;
  }

  let threshold: number;
  try {
    threshold = validateAlertThreshold(metric, rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await safeSend(
      env,
      client,
      chatId,
      `⚠️ ${escapeHtml(msg)}\n\nInténtalo de nuevo o pulsa cancelar.`,
      cancelKeyboard("al:list"),
      nowMs,
    );
    return;
  }

  const { created, alerts } = await createAlertTx(
    env.DB,
    chatId,
    metric,
    operator,
    threshold,
    nowMs,
  );
  const prefix = created
    ? "✅ <b>Alerta creada correctamente.</b>\n\n"
    : `⚠️ Has alcanzado el límite de <b>${MAX_ALERTS_PER_USER}</b> alertas.\n\n`;

  await safeSend(
    env,
    client,
    chatId,
    prefix + formatAlertsList(alerts),
    alertsListKeyboard(alerts),
    nowMs,
  );
}

async function handleAwaitingScheduleTime(
  env: Env,
  chatId: number,
  rawText: string,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const match = SCHEDULE_TIME_RE.exec(rawText.trim());
  if (!match) {
    await safeSend(
      env,
      client,
      chatId,
      "⚠️ Formato de hora no válido. Escribe una hora en formato <b>HH:MM</b> " +
        "(por ejemplo, <code>08:30</code> o <code>21:15</code>).",
      cancelKeyboard("sc:list"),
      nowMs,
    );
    return;
  }

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  await clearState(env.DB, chatId, nowMs);
  await safeSend(
    env,
    client,
    chatId,
    `⏰ Hora seleccionada: <b>${pad2(hour)}:${pad2(minute)}</b>\n\n¿Qué días quieres recibir el aviso?`,
    scheduleDaysKeyboard(hour, minute),
    nowMs,
  );
}

async function handleStateInput(
  env: Env,
  chatId: number,
  rawText: string,
  chatState: string,
  stateData: Record<string, unknown>,
  stateUpdatedAt: number | null,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const isExpired =
    stateUpdatedAt === null ||
    nowMs - stateUpdatedAt > STATE_TTL_MINUTES * 60_000;

  if (isExpired) {
    await clearState(env.DB, chatId, nowMs);
    await safeSend(
      env,
      client,
      chatId,
      "⌛ La operación anterior ha caducado. Usa el menú para intentarlo de nuevo.",
      mainMenuKeyboard(),
      nowMs,
    );
    return;
  }

  if (chatState === "awaiting_alert_value") {
    await handleAwaitingAlertValue(
      env,
      chatId,
      rawText,
      stateData,
      client,
      nowMs,
    );
    return;
  }

  if (chatState === "awaiting_schedule_time") {
    await handleAwaitingScheduleTime(env, chatId, rawText, client, nowMs);
    return;
  }

  await clearState(env.DB, chatId, nowMs);
  await safeSend(
    env,
    client,
    chatId,
    "📱 Usa el menú para continuar:",
    mainMenuKeyboard(),
    nowMs,
  );
}

async function handleWeatherAndRecordsCb(
  env: Env,
  chatId: number,
  messageId: number,
  cbId: string,
  data: string,
  tzName: string,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  if (data === "menu:main") {
    await clearState(env.DB, chatId, nowMs);
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      "📱 <b>Menú principal</b>\nSelecciona una opción:",
      mainMenuKeyboard(),
      nowMs,
    );
  } else if (data === "wx:now") {
    const reading = await fetchCurrentWeather(env.DB);
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      formatCurrentWeather(reading, tzName),
      backToMenuKeyboard(),
      nowMs,
    );
  } else if (data === "wx:today") {
    const summary = await fetchTodaySummary(env.DB, tzName, nowMs);
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      formatTodaySummary(summary, tzName),
      backToMenuKeyboard(),
      nowMs,
    );
  } else if (data.startsWith("rec:")) {
    const period = data.slice(4);
    if (!(PERIOD_TYPES as readonly string[]).includes(period)) {
      await safeAnswer(env, client, cbId, "Periodo no válido.");
      return;
    }
    const records = await fetchPeriodRecords(
      env.DB,
      period as PeriodType,
      tzName,
      null,
      nowMs,
    );
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      formatRecords(records, tzName),
      recordsPeriodKeyboard(period),
      nowMs,
    );
  }

  await safeAnswer(env, client, cbId);
}

async function handleAlertManageCb(
  env: Env,
  chatId: number,
  messageId: number,
  cbId: string,
  parts: string[],
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const action = parts[1];
  if (action === "list") {
    await clearState(env.DB, chatId, nowMs);
    const alerts = await listAlerts(env.DB, chatId);
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      formatAlertsList(alerts),
      alertsListKeyboard(alerts),
      nowMs,
    );
    await safeAnswer(env, client, cbId);
    return;
  }

  if (action === "new") {
    const alerts = await listAlerts(env.DB, chatId);
    if (alerts.length >= MAX_ALERTS_PER_USER) {
      await safeAnswer(
        env,
        client,
        cbId,
        `Has alcanzado el máximo de ${MAX_ALERTS_PER_USER} alertas.`,
        true,
      );
      return;
    }
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      "🔔 <b>Nueva alerta</b>\n\nElige la variable meteorológica:",
      alertMetricKeyboard(),
      nowMs,
    );
    await safeAnswer(env, client, cbId);
    return;
  }

  if ((action === "tog" || action === "del") && parts.length === 3) {
    const alertId = parsePositiveInt(parts[2] ?? "");
    if (alertId === null) {
      await safeAnswer(env, client, cbId, "Alerta no válida.");
      return;
    }
    const { found, alerts } = await mutateAlertTx(
      env.DB,
      chatId,
      alertId,
      action === "del",
      nowMs,
    );
    if (!found) {
      await safeAnswer(env, client, cbId, "Alerta no encontrada.", true);
      return;
    }
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      formatAlertsList(alerts),
      alertsListKeyboard(alerts),
      nowMs,
    );
    await safeAnswer(
      env,
      client,
      cbId,
      action === "del" ? "🗑️ Alerta eliminada" : "✅ Alerta actualizada",
    );
    return;
  }

  await safeAnswer(env, client, cbId, "Acción no reconocida.");
}

async function handleAlertSetCb(
  env: Env,
  chatId: number,
  messageId: number,
  cbId: string,
  metric: string,
  operator: string,
  rawThreshold: string,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  let threshold: number;
  try {
    threshold = validateAlertThreshold(metric, rawThreshold);
  } catch {
    await safeAnswer(env, client, cbId, "Umbral no válido.", true);
    return;
  }

  const { created, alerts } = await createAlertTx(
    env.DB,
    chatId,
    metric,
    operator,
    threshold,
    nowMs,
  );
  await safeEdit(
    env,
    client,
    chatId,
    messageId,
    formatAlertsList(alerts),
    alertsListKeyboard(alerts),
    nowMs,
  );
  const msg = created
    ? "✅ Alerta creada"
    : `Máximo de ${MAX_ALERTS_PER_USER} alertas alcanzado`;
  await safeAnswer(env, client, cbId, msg, !created);
}

async function handleAlertCustCb(
  env: Env,
  chatId: number,
  messageId: number,
  cbId: string,
  metric: string,
  operator: string,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const alerts = await listAlerts(env.DB, chatId);
  if (alerts.length >= MAX_ALERTS_PER_USER) {
    await safeAnswer(
      env,
      client,
      cbId,
      `Has alcanzado el máximo de ${MAX_ALERTS_PER_USER} alertas.`,
      true,
    );
    return;
  }

  await setState(
    env.DB,
    chatId,
    "awaiting_alert_value",
    { metric, operator },
    nowMs,
  );
  const [low, high] = ALERT_LIMITS[metric];
  const unit = METRIC_UNITS[metric] ?? "";
  await safeEdit(
    env,
    client,
    chatId,
    messageId,
    `✏️ Escribe el umbral numérico para <b>${METRIC_LABELS[metric]} ` +
      `${OPERATOR_LABELS[operator]}</b> (${low} a ${high} ${unit}):`,
    cancelKeyboard("al:list"),
    nowMs,
  );
  await safeAnswer(env, client, cbId);
}

async function handleAlertOpCb(
  env: Env,
  chatId: number,
  messageId: number,
  cbId: string,
  metric: string,
  operator: string,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  await safeEdit(
    env,
    client,
    chatId,
    messageId,
    `🔔 <b>Nueva alerta — ${METRIC_LABELS[metric]} (${OPERATOR_LABELS[operator]})</b>\n\n` +
      "Elige un umbral o introduce un valor personalizado:",
    alertPresetsKeyboard(metric, operator),
    nowMs,
  );
  await safeAnswer(env, client, cbId);
}

async function handleAlertWizardCb(
  env: Env,
  chatId: number,
  messageId: number,
  cbId: string,
  parts: string[],
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const action = parts[1];
  if (
    action === "m" &&
    parts.length === 3 &&
    typeof parts[2] === "string" &&
    hasOwn(ALERT_LIMITS, parts[2])
  ) {
    const metric = parts[2];
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      `🔔 <b>Nueva alerta — ${METRIC_LABELS[metric]}</b>\n\nElige la condición:`,
      alertOperatorKeyboard(metric),
      nowMs,
    );
    await safeAnswer(env, client, cbId);
    return;
  }

  if (
    parts.length < 4 ||
    typeof parts[2] !== "string" ||
    !hasOwn(ALERT_LIMITS, parts[2]) ||
    (parts[3] !== "gte" && parts[3] !== "lte")
  ) {
    await safeAnswer(env, client, cbId, "Opción no válida.");
    return;
  }

  const metric = parts[2];
  const operator = parts[3];

  if (action === "op" && parts.length === 4) {
    await handleAlertOpCb(
      env,
      chatId,
      messageId,
      cbId,
      metric,
      operator,
      client,
      nowMs,
    );
    return;
  }
  if (action === "set" && parts.length === 5) {
    await handleAlertSetCb(
      env,
      chatId,
      messageId,
      cbId,
      metric,
      operator,
      parts[4] ?? "",
      client,
      nowMs,
    );
    return;
  }
  if (action === "cust" && parts.length === 4) {
    await handleAlertCustCb(
      env,
      chatId,
      messageId,
      cbId,
      metric,
      operator,
      client,
      nowMs,
    );
    return;
  }

  await safeAnswer(env, client, cbId, "Opción no válida.");
}

async function handleScheduleManageCb(
  env: Env,
  chatId: number,
  messageId: number,
  cbId: string,
  parts: string[],
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const action = parts[1];
  if (action === "list") {
    await clearState(env.DB, chatId, nowMs);
    const schedules = await listSchedules(env.DB, chatId);
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      formatSchedulesList(schedules),
      schedulesListKeyboard(schedules),
      nowMs,
    );
    await safeAnswer(env, client, cbId);
    return;
  }

  if (action === "new" || action === "cust") {
    const schedules = await listSchedules(env.DB, chatId);
    if (schedules.length >= MAX_SCHEDULES_PER_USER) {
      await safeAnswer(
        env,
        client,
        cbId,
        `Has alcanzado el máximo de ${MAX_SCHEDULES_PER_USER} avisos diarios.`,
        true,
      );
      return;
    }
    if (action === "new") {
      await safeEdit(
        env,
        client,
        chatId,
        messageId,
        "⏰ <b>Nuevo aviso diario</b>\n\nElige la hora de envío:",
        scheduleHourKeyboard(),
        nowMs,
      );
    } else {
      await setState(env.DB, chatId, "awaiting_schedule_time", {}, nowMs);
      await safeEdit(
        env,
        client,
        chatId,
        messageId,
        "⏰ Escribe la hora a la que quieres recibir el aviso diario en formato " +
          "<b>HH:MM</b> (por ejemplo, <code>08:30</code>):",
        cancelKeyboard("sc:list"),
        nowMs,
      );
    }
    await safeAnswer(env, client, cbId);
    return;
  }

  if ((action === "tog" || action === "del") && parts.length === 3) {
    const schedId = parsePositiveInt(parts[2] ?? "");
    if (schedId === null) {
      await safeAnswer(env, client, cbId, "Aviso no válido.");
      return;
    }
    const { found, schedules } = await mutateScheduleTx(
      env.DB,
      chatId,
      schedId,
      action === "del",
      nowMs,
    );
    if (!found) {
      await safeAnswer(env, client, cbId, "Aviso no encontrado.", true);
      return;
    }
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      formatSchedulesList(schedules),
      schedulesListKeyboard(schedules),
      nowMs,
    );
    await safeAnswer(
      env,
      client,
      cbId,
      action === "del" ? "🗑️ Aviso eliminado" : "✅ Aviso actualizado",
    );
    return;
  }

  await safeAnswer(env, client, cbId, "Acción no reconocida.");
}

function parseHourMinute(parts: string[]): [number, number] | null {
  const hourRaw = parts[2];
  const minuteRaw = parts.length >= 4 ? parts[3] : "0";
  if (
    typeof hourRaw !== "string" ||
    !HOUR_OR_MINUTE_RE.test(hourRaw) ||
    typeof minuteRaw !== "string" ||
    !HOUR_OR_MINUTE_RE.test(minuteRaw)
  ) {
    return null;
  }
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
    return [hour, minute];
  }
  return null;
}

async function handleScheduleWizardCb(
  env: Env,
  chatId: number,
  messageId: number,
  cbId: string,
  parts: string[],
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const parsed = parseHourMinute(parts);
  if (parsed === null) {
    await safeAnswer(env, client, cbId, "Hora no válida.");
    return;
  }

  const [hour, minute] = parsed;
  const action = parts[1];

  if (action === "h" && parts.length === 3) {
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      `⏰ <b>Nuevo aviso diario (${pad2(hour)}:XX)</b>\n\nElige los minutos:`,
      scheduleMinuteKeyboard(hour),
      nowMs,
    );
    await safeAnswer(env, client, cbId);
    return;
  }

  if (action === "m" && parts.length === 4) {
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      `⏰ <b>Nuevo aviso diario (${pad2(hour)}:${pad2(minute)})</b>\n\n¿Qué días quieres recibirlo?`,
      scheduleDaysKeyboard(hour, minute),
      nowMs,
    );
    await safeAnswer(env, client, cbId);
    return;
  }

  if (
    action === "d" &&
    parts.length === 5 &&
    typeof parts[4] === "string" &&
    hasOwn(DAYS_MODE_LABELS, parts[4])
  ) {
    const notifyTime = `${pad2(hour)}:${pad2(minute)}:00`;
    const { status, schedules } = await createScheduleTx(
      env.DB,
      chatId,
      notifyTime,
      parts[4],
      nowMs,
    );
    await safeEdit(
      env,
      client,
      chatId,
      messageId,
      formatSchedulesList(schedules),
      schedulesListKeyboard(schedules),
      nowMs,
    );
    const feedback = {
      created: "✅ Aviso programado",
      duplicate: "ℹ️ Ese aviso ya existe.",
      limit: `Máximo de ${MAX_SCHEDULES_PER_USER} avisos alcanzado`,
    }[status];
    await safeAnswer(env, client, cbId, feedback, status === "limit");
    return;
  }

  await safeAnswer(env, client, cbId, "Opción no válida.");
}

function extractPrivateChatId(chat: unknown): number | null {
  if (!isPlainObject(chat) || chat.type !== "private") {
    return null;
  }
  const chatId = chat.id;
  if (typeof chatId !== "number" || !Number.isSafeInteger(chatId)) {
    return null;
  }
  return chatId;
}

function isValidCallbackSender(fromUser: unknown, chatId: number): boolean {
  if (!isPlainObject(fromUser) || !("id" in fromUser)) {
    return true;
  }
  return typeof fromUser.id === "number" && fromUser.id === chatId;
}

async function routeCallbackData(
  env: Env,
  chatId: number,
  messageId: number,
  cbId: string,
  data: string,
  tzName: string,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const parts = data.split(":");
  if (
    data === "menu:main" ||
    data.startsWith("wx:") ||
    data.startsWith("rec:")
  ) {
    await handleWeatherAndRecordsCb(
      env,
      chatId,
      messageId,
      cbId,
      data,
      tzName,
      client,
      nowMs,
    );
    return;
  }

  if (data.startsWith("al:") && parts.length >= 2) {
    const isManage =
      parts[1] === "list" ||
      parts[1] === "new" ||
      parts[1] === "tog" ||
      parts[1] === "del";
    if (isManage) {
      await handleAlertManageCb(
        env,
        chatId,
        messageId,
        cbId,
        parts,
        client,
        nowMs,
      );
    } else {
      await handleAlertWizardCb(
        env,
        chatId,
        messageId,
        cbId,
        parts,
        client,
        nowMs,
      );
    }
    return;
  }

  if (data.startsWith("sc:") && parts.length >= 2) {
    const isManage =
      parts[1] === "list" ||
      parts[1] === "new" ||
      parts[1] === "cust" ||
      parts[1] === "tog" ||
      parts[1] === "del";
    if (isManage) {
      await handleScheduleManageCb(
        env,
        chatId,
        messageId,
        cbId,
        parts,
        client,
        nowMs,
      );
    } else {
      await handleScheduleWizardCb(
        env,
        chatId,
        messageId,
        cbId,
        parts,
        client,
        nowMs,
      );
    }
    return;
  }

  await safeAnswer(env, client, cbId);
}

async function handleCallbackQuery(
  env: Env,
  cb: Record<string, unknown>,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const cbId = typeof cb.id === "string" && cb.id.length > 0 ? cb.id : null;
  const msg = isPlainObject(cb.message) ? cb.message : {};
  const chatId = extractPrivateChatId(msg.chat);
  const messageId = msg.message_id;

  if (
    cbId === null ||
    chatId === null ||
    typeof messageId !== "number" ||
    !Number.isSafeInteger(messageId)
  ) {
    return;
  }

  const fromUser = cb.from;
  if (!isValidCallbackSender(fromUser, chatId)) {
    return;
  }

  const allowedChatIds = parseAllowedChatIds(env.TELEGRAM_ALLOWED_CHAT_IDS);
  if (allowedChatIds.size > 0 && !allowedChatIds.has(chatId)) {
    await safeAnswer(
      env,
      client,
      cbId,
      "⛔ Este bot está restringido a usuarios autorizados.",
      true,
    );
    return;
  }

  await upsertUser(
    env.DB,
    chatId,
    isPlainObject(fromUser) ? fromUser : {},
    nowMs,
  );
  const tzName = env.TZ?.trim() || DEFAULT_TIMEZONE;
  const cbData = typeof cb.data === "string" ? cb.data : "";
  await routeCallbackData(
    env,
    chatId,
    messageId,
    cbId,
    cbData,
    tzName,
    client,
    nowMs,
  );
}

async function handleMessage(
  env: Env,
  message: Record<string, unknown>,
  client: TelegramClient,
  nowMs: number,
): Promise<void> {
  const chatId = extractPrivateChatId(message.chat);
  const textBody = message.text;
  if (chatId === null || typeof textBody !== "string") {
    return;
  }

  const allowedChatIds = parseAllowedChatIds(env.TELEGRAM_ALLOWED_CHAT_IDS);
  if (allowedChatIds.size > 0 && !allowedChatIds.has(chatId)) {
    await safeSend(
      env,
      client,
      chatId,
      "⛔ Este bot está restringido a usuarios autorizados.",
      null,
      nowMs,
    );
    return;
  }

  const fromUser = isPlainObject(message.from) ? message.from : {};
  const { chatState, stateData, stateUpdatedAt } = await upsertUser(
    env.DB,
    chatId,
    fromUser,
    nowMs,
  );

  const stripped = textBody.trim();
  const tzName = env.TZ?.trim() || DEFAULT_TIMEZONE;
  const firstName =
    typeof fromUser.first_name === "string" ? fromUser.first_name : null;

  if (stripped.startsWith("/")) {
    await handleCommand(env, chatId, firstName, stripped, tzName, client, nowMs);
    return;
  }

  if (chatState) {
    await handleStateInput(
      env,
      chatId,
      stripped,
      chatState,
      stateData,
      stateUpdatedAt,
      client,
      nowMs,
    );
    return;
  }

  await safeSend(
    env,
    client,
    chatId,
    "🤖 Usa el menú o los comandos (/tiempo, /hoy, /records, /alertas, /avisos) para interactuar.",
    mainMenuKeyboard(),
    nowMs,
  );
}

/**
 * Dispatch a Telegram webhook update safely without throwing unhandled errors.
 */
export async function handleTelegramUpdate(
  env: Env,
  payload: Record<string, unknown>,
  clientOverride?: TelegramClient,
  nowMs?: number,
): Promise<void> {
  const currentMs = nowMs ?? Date.now();
  const activeClient =
    clientOverride ??
    new TelegramClient((env.TELEGRAM_BOT_TOKEN ?? "").trim());

  try {
    if (isPlainObject(payload.callback_query)) {
      await handleCallbackQuery(
        env,
        payload.callback_query,
        activeClient,
        currentMs,
      );
    } else if (isPlainObject(payload.message)) {
      await handleMessage(env, payload.message, activeClient, currentMs);
    }
  } catch (err) {
    const rawErr =
      err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    console.error(
      JSON.stringify({
        event: "telegram_update_unhandled_error",
        error: sanitizeTelegramError(rawErr, env.TELEGRAM_BOT_TOKEN),
      }),
    );
  }
}
