/**
 * Pure Spanish HTML message formatters and inline keyboard builders for Telegram.
 * 1:1 parity with `weather-api/app/services/telegram/formatters.py`.
 */

import { degreesToCardinal } from "../services/weatherQueries";
import type {
  PeriodType,
  RecordEntryPayload,
  TodaySummaryPayload,
  WeatherPeriodRecordsPayload,
  WeatherResponsePayload,
} from "../types";
import { DEFAULT_TIMEZONE, formatLocalDateTime } from "../utils/time";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "./client";

export const METRIC_LABELS: Record<string, string> = {
  temperature: "Temperatura",
  wind_speed: "Viento",
  humidity: "Humedad",
};

export const METRIC_UNITS: Record<string, string> = {
  temperature: "°C",
  wind_speed: "km/h",
  humidity: "%",
};

export const METRIC_EMOJIS: Record<string, string> = {
  temperature: "🌡️",
  wind_speed: "💨",
  humidity: "💧",
};

export const OPERATOR_LABELS: Record<string, string> = {
  gte: "≥",
  lte: "≤",
};

export const OPERATOR_BUTTON_LABELS: Record<string, string> = {
  gte: "📈 Mayor o igual (≥)",
  lte: "📉 Menor o igual (≤)",
};

export const ALERT_PRESETS: Record<string, readonly number[]> = {
  "temperature:gte": [25, 30, 35, 40],
  "temperature:lte": [0, 5, 10, 15],
  "wind_speed:gte": [20, 30, 40, 60],
  "wind_speed:lte": [5, 10, 15, 20],
  "humidity:gte": [75, 85, 90, 95],
  "humidity:lte": [20, 30, 40, 50],
};

export const PERIOD_LABELS: Record<PeriodType, string> = {
  daily: "Hoy",
  weekly: "Esta semana",
  monthly: "Este mes",
  yearly: "Este año",
  all_time: "Histórico total",
};

export const DAYS_MODE_LABELS: Record<string, string> = {
  daily: "Todos los días",
  weekdays: "Lunes a viernes",
  weekends: "Fines de semana",
};

export const SCHEDULE_HOURS = [7, 8, 9, 10, 12, 14, 16, 18, 20, 21, 22, 23] as const;
export const SCHEDULE_MINUTES = [0, 15, 30, 45] as const;

export type RecordDisplaySpec = readonly [
  recordKey: string,
  label: string,
  unit: string,
  decimals: number,
];

export const RECORD_DISPLAY_SPECS: readonly RecordDisplaySpec[] = [
  ["temperature_max", "🌡️ Temp. máxima", "°C", 1],
  ["temperature_min", "❄️ Temp. mínima", "°C", 1],
  ["humidity_max", "💧 Humedad máx.", "%", 0],
  ["humidity_min", "🏜️ Humedad mín.", "%", 0],
  ["pressure_max", "🔵 Presión máx.", "hPa", 1],
  ["pressure_min", "🔻 Presión mín.", "hPa", 1],
  ["wind_speed_max", "💨 Viento máx.", "km/h", 1],
  ["wind_gust_max", "🌬️ Racha máx.", "km/h", 1],
  ["rain_sum", "🌧️ Lluvia acumulada", "mm", 1],
  ["rain_max", "☔ Pico de lluvia", "mm", 1],
  ["uv_index_max", "☀️ Índice UV máx.", "", 1],
  ["illuminance_max", "💡 Luminosidad máx.", "lx", 0],
] as const;

export interface AlertItem {
  id: number;
  metric: string;
  operator: string;
  threshold: number;
  enabled: boolean | number;
}

export interface ScheduleItem {
  id: number;
  notify_time: string;
  days_mode: string;
  enabled: boolean | number;
}

const TZ_OFFSET_SUFFIX_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;

/**
 * Escape special HTML characters (`&`, `<`, `>`, `"`, `'`) matching Python `html.escape(..., quote=True)`.
 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

function btn(text: string, callbackData: string): InlineKeyboardButton {
  return { text, callback_data: callbackData };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function toEpochMs(value: number | string | Date): number {
  if (typeof value === "number") {
    return value;
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  const normalized = TZ_OFFSET_SUFFIX_RE.test(value) ? value : `${value}Z`;
  return Date.parse(normalized);
}

/**
 * Format an optional numeric metric with units or return `"N/D"` for null/non-finite values.
 */
export function formatValue(
  value: number | null | undefined,
  unit: string = "",
  decimals: number = 1,
): string {
  if (
    value === null ||
    value === undefined ||
    typeof value !== "number" ||
    !Number.isFinite(value)
  ) {
    return "N/D";
  }
  const normalized = Object.is(value, -0) ? 0 : value;
  const formatted = normalized.toFixed(decimals);
  return unit ? `${formatted} ${unit}`.trim() : formatted;
}

/**
 * Format wind direction with Spanish cardinal sector and rounded degrees, or `"N/D"`.
 */
export function formatWindDirection(
  degrees: number | null | undefined,
): string {
  if (
    degrees === null ||
    degrees === undefined ||
    typeof degrees !== "number" ||
    !Number.isFinite(degrees)
  ) {
    return "N/D";
  }
  const normalized = Object.is(degrees, -0) ? 0 : degrees;
  return `${degreesToCardinal(normalized)} (${normalized.toFixed(0)}°)`;
}

/**
 * Format a schedule time string (`"HH:MM:SS"` or `"HH:MM"`) as `"HH:MM"`.
 */
export function formatNotifyTime(notifyTime: string): string {
  return notifyTime.slice(0, 5);
}

function formatRecordLines(
  records: Record<string, RecordEntryPayload>,
  tzName: string,
  specs: readonly RecordDisplaySpec[] = RECORD_DISPLAY_SPECS,
  includeDate: boolean = true,
): string[] {
  const lines: string[] = [];
  for (const [key, label, unit, decimals] of specs) {
    const entry = records[key];
    if (!entry) {
      continue;
    }
    const localTs = includeDate
      ? formatLocalDateTime(toEpochMs(entry.recorded_at), tzName, true, false)
      : formatLocalDateTime(toEpochMs(entry.recorded_at), tzName, false);
    const valStr = formatValue(entry.value, unit, decimals);
    lines.push(`• ${label}: <b>${valStr}</b> <i>(${localTs})</i>`);
  }
  return lines;
}

/**
 * Build the main navigation inline keyboard.
 */
export function mainMenuKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [btn("🌤️ Tiempo actual", "wx:now"), btn("📊 Resumen de hoy", "wx:today")],
      [btn("🏆 Récords", "rec:daily")],
      [btn("🔔 Mis alertas", "al:list"), btn("⏰ Avisos diarios", "sc:list")],
    ],
  };
}

/**
 * Build a single-button keyboard returning to the main menu.
 */
export function backToMenuKeyboard(): InlineKeyboardMarkup {
  return { inline_keyboard: [[btn("⬅️ Menú principal", "menu:main")]] };
}

/**
 * Build a single-button cancel keyboard returning to the given callback.
 */
export function cancelKeyboard(
  backCallback: string = "menu:main",
): InlineKeyboardMarkup {
  return { inline_keyboard: [[btn("❌ Cancelar", backCallback)]] };
}

/**
 * Format the Spanish welcome message with HTML-escaped user name.
 */
export function formatWelcome(firstName?: string | null): string {
  const cleaned = firstName ? firstName.trim() : "";
  const greeting = cleaned
    ? `¡Hola, <b>${escapeHtml(cleaned)}</b>!`
    : "¡Hola!";
  return (
    `${greeting} 👋\n\n` +
    "Bienvenido al bot de la estación meteorológica <b>Ecowitt WS90</b>.\n" +
    "Aquí puedes consultar el tiempo en directo, los récords históricos y " +
    "configurar tus alertas o avisos diarios.\n\n" +
    "<b>Comandos rápidos:</b>\n" +
    "• /tiempo — Lectura actual\n" +
    "• /hoy — Resumen del día\n" +
    "• /records — Récords históricos\n" +
    "• /alertas — Alertas por umbral\n" +
    "• /avisos — Resúmenes diarios programados\n" +
    "• /menu — Menú principal"
  );
}

/**
 * Format the latest weather reading in Spanish HTML.
 */
export function formatCurrentWeather(
  reading: WeatherResponsePayload | null,
  tzName: string = DEFAULT_TIMEZONE,
): string {
  if (reading === null) {
    return (
      "⚠️ <b>Sin datos disponibles</b>\n" +
      "Todavía no hay lecturas registradas de la estación."
    );
  }

  const timestampStr = formatLocalDateTime(
    toEpochMs(reading.time),
    tzName,
    true,
    true,
  );

  const lines = [
    "🌤️ <b>Tiempo actual — Ecowitt WS90</b>",
    `🕒 <i>Actualizado: ${timestampStr}</i>`,
    "",
    `🌡️ Temperatura: <b>${formatValue(reading.temperature, "°C", 1)}</b>`,
    `💧 Humedad: <b>${formatValue(reading.humidity, "%", 0)}</b>`,
    `🔵 Presión: <b>${formatValue(reading.pressure, "hPa", 1)}</b>`,
    `💨 Viento: <b>${formatValue(reading.wind_speed, "km/h", 1)}</b> (${formatWindDirection(reading.wind_direction)})`,
    `🌬️ Racha máx.: <b>${formatValue(reading.wind_gust, "km/h", 1)}</b>`,
    `🌧️ Lluvia: <b>${formatValue(reading.rain, "mm", 1)}</b>`,
    `☀️ Índice UV: <b>${formatValue(reading.uv_index, "", 1)}</b>`,
    `💡 Luminosidad: <b>${formatValue(reading.illuminance, "lx", 0)}</b>`,
  ];
  return lines.join("\n");
}

/**
 * Format today's weather summary combining current reading and daily records.
 */
export function formatTodaySummary(
  summary: TodaySummaryPayload,
  tzName: string = DEFAULT_TIMEZONE,
): string {
  const reading = summary.current ?? null;
  const daily = summary.daily;
  const safeKey = escapeHtml(daily.period_key);

  const lines: string[] = [`📊 <b>Resumen de hoy (${safeKey})</b>`];
  if (reading !== null) {
    const localTime = formatLocalDateTime(
      toEpochMs(reading.time),
      tzName,
      false,
    );
    lines.push(
      "",
      `<b>Lectura actual (${localTime}):</b>`,
      `• 🌡️ ${formatValue(reading.temperature, "°C", 1)} · ` +
        `💧 ${formatValue(reading.humidity, "%", 0)} · ` +
        `💨 ${formatValue(reading.wind_speed, "km/h", 1)}`,
    );
  } else {
    lines.push("", "<i>Sin lectura actual reciente.</i>");
  }

  const recordLines = formatRecordLines(
    daily.records,
    tzName,
    RECORD_DISPLAY_SPECS,
    false,
  );
  lines.push("");
  if (recordLines.length > 0) {
    lines.push("<b>Extremos y acumulados del día:</b>");
    lines.push(...recordLines);
  } else {
    lines.push("<i>Todavía no hay récords registrados para hoy.</i>");
  }

  return lines.join("\n");
}

/**
 * Format historical weather records for the given period.
 */
export function formatRecords(
  periodResp: WeatherPeriodRecordsPayload,
  tzName: string = DEFAULT_TIMEZONE,
): string {
  const periodTitle =
    PERIOD_LABELS[periodResp.period_type] ?? periodResp.period_type;
  const safeKey = escapeHtml(periodResp.period_key);
  const includeDate = periodResp.period_type !== "daily";

  const lines: string[] = [
    `🏆 <b>Récords — ${escapeHtml(periodTitle)} (${safeKey})</b>`,
    "",
  ];
  const recordLines = formatRecordLines(
    periodResp.records,
    tzName,
    RECORD_DISPLAY_SPECS,
    includeDate,
  );
  if (recordLines.length > 0) {
    lines.push(...recordLines);
  } else {
    lines.push("<i>No hay récords registrados para este periodo.</i>");
  }
  return lines.join("\n");
}

/**
 * Build inline keyboard to switch between record time horizons.
 */
export function recordsPeriodKeyboard(
  activePeriod: string,
): InlineKeyboardMarkup {
  const buttons: InlineKeyboardButton[] = [];
  for (const [periodKey, label] of Object.entries(PERIOD_LABELS)) {
    const prefix = periodKey === activePeriod ? "✅ " : "";
    buttons.push(btn(`${prefix}${label}`, `rec:${periodKey}`));
  }

  return {
    inline_keyboard: [
      buttons.slice(0, 3),
      buttons.slice(3),
      [btn("⬅️ Menú principal", "menu:main")],
    ],
  };
}

/**
 * Format the user's configured threshold alerts in Spanish HTML.
 */
export function formatAlertsList(alerts: ReadonlyArray<AlertItem>): string {
  if (alerts.length === 0) {
    return (
      "🔔 <b>Mis alertas</b>\n\n" +
      "No tienes ninguna alerta configurada.\n" +
      "Pulsa <b>➕ Nueva alerta</b> para recibir un aviso cuando una variable " +
      "supere o baje de un umbral."
    );
  }

  const lines: string[] = ["🔔 <b>Mis alertas configuradas</b>", ""];
  alerts.forEach((alert, idx) => {
    const indexNum = idx + 1;
    const status = Boolean(alert.enabled) ? "🟢 Activa" : "⏸️ Pausada";
    const metricName =
      METRIC_LABELS[alert.metric] ?? escapeHtml(String(alert.metric));
    const unit = METRIC_UNITS[alert.metric] ?? "";
    const opSymbol =
      OPERATOR_LABELS[alert.operator] ?? escapeHtml(String(alert.operator));
    const thresholdStr = formatValue(alert.threshold, unit, 1);
    lines.push(
      `<b>#${indexNum}</b> · ${status}\n` +
        `    ${metricName} ${opSymbol} <b>${thresholdStr}</b>`,
    );
  });
  return lines.join("\n");
}

/**
 * Build inline keyboard with toggle/delete actions for each alert.
 */
export function alertsListKeyboard(
  alerts: ReadonlyArray<AlertItem>,
): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  alerts.forEach((alert, idx) => {
    const indexNum = idx + 1;
    const toggleLabel = Boolean(alert.enabled)
      ? `⏸️ Pausar #${indexNum}`
      : `▶️ Activar #${indexNum}`;
    rows.push([
      btn(toggleLabel, `al:tog:${alert.id}`),
      btn(`🗑️ Eliminar #${indexNum}`, `al:del:${alert.id}`),
    ]);
  });
  rows.push([btn("➕ Nueva alerta", "al:new")]);
  rows.push([btn("⬅️ Menú principal", "menu:main")]);
  return { inline_keyboard: rows };
}

/**
 * Build inline keyboard to choose an alert metric.
 */
export function alertMetricKeyboard(): InlineKeyboardMarkup {
  const metricRows: InlineKeyboardButton[][] = Object.entries(METRIC_LABELS).map(
    ([key, label]) => [btn(`${METRIC_EMOJIS[key]} ${label}`, `al:m:${key}`)],
  );
  metricRows.push([btn("❌ Cancelar", "al:list")]);
  return { inline_keyboard: metricRows };
}

/**
 * Build inline keyboard to choose `gte` or `lte` operator for an alert metric.
 */
export function alertOperatorKeyboard(metric: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [btn(OPERATOR_BUTTON_LABELS.gte, `al:op:${metric}:gte`)],
      [btn(OPERATOR_BUTTON_LABELS.lte, `al:op:${metric}:lte`)],
      [btn("⬅️ Cambiar variable", "al:new"), btn("❌ Cancelar", "al:list")],
    ],
  };
}

/**
 * Build inline keyboard with preset threshold values plus custom input.
 */
export function alertPresetsKeyboard(
  metric: string,
  operator: string,
): InlineKeyboardMarkup {
  const presets = ALERT_PRESETS[`${metric}:${operator}`] ?? [];
  const unit = METRIC_UNITS[metric] ?? "";
  const presetButtons = presets.map((val) =>
    btn(`${val} ${unit}`.trim(), `al:set:${metric}:${operator}:${val}`),
  );
  const rows: InlineKeyboardButton[][] = [];
  if (presetButtons.length > 0) {
    rows.push(presetButtons.slice(0, 2));
    if (presetButtons.length > 2) {
      rows.push(presetButtons.slice(2));
    }
  }
  rows.push([btn("✏️ Valor personalizado", `al:cust:${metric}:${operator}`)]);
  rows.push([btn("❌ Cancelar", "al:list")]);
  return { inline_keyboard: rows };
}

/**
 * Format the user's scheduled daily reports in Spanish HTML.
 */
export function formatSchedulesList(
  schedules: ReadonlyArray<ScheduleItem>,
): string {
  if (schedules.length === 0) {
    return (
      "⏰ <b>Avisos diarios</b>\n\n" +
      "No tienes ningún aviso diario programado.\n" +
      "Pulsa <b>➕ Nuevo aviso</b> para recibir un resumen meteorológico automático " +
      "a la hora que elijas."
    );
  }

  const lines: string[] = ["⏰ <b>Mis avisos diarios</b>", ""];
  schedules.forEach((sched, idx) => {
    const indexNum = idx + 1;
    const status = Boolean(sched.enabled) ? "🟢 Activo" : "⏸️ Pausado";
    const timeStr = formatNotifyTime(sched.notify_time);
    const daysLabel =
      DAYS_MODE_LABELS[sched.days_mode] ?? escapeHtml(String(sched.days_mode));
    lines.push(
      `<b>#${indexNum}</b> · ${status} · <b>${timeStr}</b> (${daysLabel})`,
    );
  });
  return lines.join("\n");
}

/**
 * Build inline keyboard with toggle/delete actions for each schedule.
 */
export function schedulesListKeyboard(
  schedules: ReadonlyArray<ScheduleItem>,
): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  schedules.forEach((sched, idx) => {
    const indexNum = idx + 1;
    const toggleLabel = Boolean(sched.enabled)
      ? `⏸️ Pausar #${indexNum}`
      : `▶️ Activar #${indexNum}`;
    rows.push([
      btn(toggleLabel, `sc:tog:${sched.id}`),
      btn(`🗑️ Eliminar #${indexNum}`, `sc:del:${sched.id}`),
    ]);
  });
  rows.push([btn("➕ Nuevo aviso", "sc:new")]);
  rows.push([btn("⬅️ Menú principal", "menu:main")]);
  return { inline_keyboard: rows };
}

/**
 * Build inline keyboard with a grid of common hours and custom time option.
 */
export function scheduleHourKeyboard(): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  for (let i = 0; i < SCHEDULE_HOURS.length; i += 4) {
    const chunk = SCHEDULE_HOURS.slice(i, i + 4);
    rows.push(chunk.map((hour) => btn(`${pad2(hour)}:00`, `sc:h:${hour}`)));
  }
  rows.push([btn("✏️ Hora personalizada (HH:MM)", "sc:cust")]);
  rows.push([btn("❌ Cancelar", "sc:list")]);
  return { inline_keyboard: rows };
}

/**
 * Build inline keyboard to choose 15-minute intervals for the selected hour.
 */
export function scheduleMinuteKeyboard(hour: number): InlineKeyboardMarkup {
  const minuteButtons = SCHEDULE_MINUTES.map((minute) =>
    btn(`${pad2(hour)}:${pad2(minute)}`, `sc:m:${hour}:${minute}`),
  );
  return {
    inline_keyboard: [
      minuteButtons,
      [btn("⬅️ Cambiar hora", "sc:new"), btn("❌ Cancelar", "sc:list")],
    ],
  };
}

/**
 * Build inline keyboard to choose recurrence mode for a scheduled report.
 */
export function scheduleDaysKeyboard(
  hour: number,
  minute: number,
): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = Object.entries(DAYS_MODE_LABELS).map(
    ([mode, label]) => [btn(label, `sc:d:${hour}:${minute}:${mode}`)],
  );
  rows.push([btn("❌ Cancelar", "sc:list")]);
  return { inline_keyboard: rows };
}

/**
 * Format a triggered threshold alert notification in Spanish HTML.
 */
export function formatAlertNotification(
  metric: string,
  operator: string,
  threshold: number,
  currentValue: number,
  recordedAt: number | string | Date,
  tzName: string = DEFAULT_TIMEZONE,
): string {
  const emoji = METRIC_EMOJIS[metric] ?? "🔔";
  const metricName = METRIC_LABELS[metric] ?? escapeHtml(metric);
  const unit = METRIC_UNITS[metric] ?? "";
  const opSymbol = OPERATOR_LABELS[operator] ?? escapeHtml(operator);
  const localTs = formatLocalDateTime(toEpochMs(recordedAt), tzName, true, true);

  return (
    "🚨 <b>Alerta meteorológica activada</b>\n\n" +
    `${emoji} <b>${metricName}</b>: <b>${formatValue(currentValue, unit, 1)}</b>\n` +
    `📏 Condición: ${metricName} ${opSymbol} <b>${formatValue(threshold, unit, 1)}</b>\n` +
    `🕒 Hora de lectura: <i>${localTs}</i>`
  );
}

/**
 * Format a scheduled daily weather report combining reading and today's summary.
 */
export function formatScheduledReport(
  reading: WeatherResponsePayload | null,
  summary: TodaySummaryPayload,
  tzName: string = DEFAULT_TIMEZONE,
): string {
  const reportSummary: TodaySummaryPayload = {
    current: reading !== null ? reading : summary.current,
    daily: summary.daily,
  };
  const body = formatTodaySummary(reportSummary, tzName);
  return `⏰ <b>Aviso meteorológico programado</b>\n\n${body}`;
}
