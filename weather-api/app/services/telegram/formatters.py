"""Pure Spanish HTML message formatters and inline keyboard builders for Telegram."""

from datetime import datetime, time, timezone
import html
import math
from typing import Any
from zoneinfo import ZoneInfo

from app.schemas import RecordEntry, WeatherPeriodRecordsResponse, WeatherResponse
from app.services.weather_queries import degrees_to_cardinal

METRIC_LABELS: dict[str, str] = {
    "temperature": "Temperatura",
    "wind_speed": "Viento",
    "humidity": "Humedad",
}

METRIC_UNITS: dict[str, str] = {
    "temperature": "°C",
    "wind_speed": "km/h",
    "humidity": "%",
}

METRIC_EMOJIS: dict[str, str] = {
    "temperature": "🌡️",
    "wind_speed": "💨",
    "humidity": "💧",
}

OPERATOR_LABELS: dict[str, str] = {
    "gte": "≥",
    "lte": "≤",
}

OPERATOR_BUTTON_LABELS: dict[str, str] = {
    "gte": "📈 Mayor o igual (≥)",
    "lte": "📉 Menor o igual (≤)",
}

ALERT_PRESETS: dict[tuple[str, str], tuple[int, ...]] = {
    ("temperature", "gte"): (25, 30, 35, 40),
    ("temperature", "lte"): (0, 5, 10, 15),
    ("wind_speed", "gte"): (20, 30, 40, 60),
    ("wind_speed", "lte"): (5, 10, 15, 20),
    ("humidity", "gte"): (75, 85, 90, 95),
    ("humidity", "lte"): (20, 30, 40, 50),
}

PERIOD_LABELS: dict[str, str] = {
    "daily": "Hoy",
    "weekly": "Esta semana",
    "monthly": "Este mes",
    "yearly": "Este año",
    "all_time": "Histórico total",
}

DAYS_MODE_LABELS: dict[str, str] = {
    "daily": "Todos los días",
    "weekdays": "Lunes a viernes",
    "weekends": "Fines de semana",
}

SCHEDULE_HOURS: tuple[int, ...] = (7, 8, 9, 10, 12, 14, 16, 18, 20, 21, 22, 23)
SCHEDULE_MINUTES: tuple[int, ...] = (0, 15, 30, 45)

# (record_key, label, unit, decimals)
RECORD_DISPLAY_SPECS: tuple[tuple[str, str, str, int], ...] = (
    ("temperature_max", "🌡️ Temp. máxima", "°C", 1),
    ("temperature_min", "❄️ Temp. mínima", "°C", 1),
    ("humidity_max", "💧 Humedad máx.", "%", 0),
    ("humidity_min", "🏜️ Humedad mín.", "%", 0),
    ("pressure_max", "🔵 Presión máx.", "hPa", 1),
    ("pressure_min", "🔻 Presión mín.", "hPa", 1),
    ("wind_speed_max", "💨 Viento máx.", "km/h", 1),
    ("wind_gust_max", "🌬️ Racha máx.", "km/h", 1),
    ("rain_sum", "🌧️ Lluvia acumulada", "mm", 1),
    ("rain_max", "☔ Pico de lluvia", "mm", 1),
    ("uv_index_max", "☀️ Índice UV máx.", "", 1),
    ("illuminance_max", "💡 Luminosidad máx.", "lx", 0),
)


def _btn(text: str, callback_data: str) -> dict[str, str]:
    """Build a single Telegram InlineKeyboardButton dict."""
    return {"text": text, "callback_data": callback_data}


def _to_local_dt(dt: datetime, tz_name: str) -> datetime:
    """Convert a datetime (treating naive as UTC) into the configured timezone."""
    aware = dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    return aware.astimezone(ZoneInfo(tz_name))


def _format_value(value: float | None, unit: str = "", decimals: int = 1) -> str:
    """Format an optional float metric with units or return N/D."""
    if value is None or not math.isfinite(value):
        return "N/D"
    formatted = f"{value:.{decimals}f}"
    return f"{formatted} {unit}".strip() if unit else formatted


def _format_wind_direction(degrees: float | None) -> str:
    """Format wind direction with Spanish cardinal sector and degrees."""
    if degrees is None or not math.isfinite(degrees):
        return "N/D"
    return f"{degrees_to_cardinal(degrees)} ({degrees:.0f}°)"


def _format_notify_time(notify_time: time | str) -> str:
    """Format a schedule time object or string as HH:MM."""
    if isinstance(notify_time, str):
        return notify_time[:5]
    return notify_time.strftime("%H:%M")


def _format_record_lines(
    records: dict[str, RecordEntry],
    tz_name: str,
    specs: tuple[tuple[str, str, str, int], ...] = RECORD_DISPLAY_SPECS,
    include_date: bool = True,
) -> list[str]:
    """Build formatted HTML lines for matching records in RECORD_DISPLAY_SPECS order."""
    time_fmt = "%d/%m %H:%M" if include_date else "%H:%M"
    lines: list[str] = []
    for key, label, unit, decimals in specs:
        entry = records.get(key)
        if entry is None:
            continue
        local_ts = _to_local_dt(entry.recorded_at, tz_name).strftime(time_fmt)
        val_str = _format_value(entry.value, unit, decimals)
        lines.append(f"• {label}: <b>{val_str}</b> <i>({local_ts})</i>")
    return lines


def main_menu_keyboard() -> dict[str, Any]:
    """Build the main navigation inline keyboard."""
    return {
        "inline_keyboard": [
            [_btn("🌤️ Tiempo actual", "wx:now"), _btn("📊 Resumen de hoy", "wx:today")],
            [_btn("🏆 Récords", "rec:daily")],
            [_btn("🔔 Mis alertas", "al:list"), _btn("⏰ Avisos diarios", "sc:list")],
        ]
    }


def back_to_menu_keyboard() -> dict[str, Any]:
    """Build a single-button keyboard returning to the main menu."""
    return {"inline_keyboard": [[_btn("⬅️ Menú principal", "menu:main")]]}


def cancel_keyboard(back_callback: str = "menu:main") -> dict[str, Any]:
    """Build a single-button cancel keyboard returning to the given callback."""
    return {"inline_keyboard": [[_btn("❌ Cancelar", back_callback)]]}


def format_welcome(first_name: str | None) -> str:
    """Format the Spanish welcome message with HTML-escaped user name."""
    cleaned = first_name.strip() if first_name else ""
    greeting = f"¡Hola, <b>{html.escape(cleaned)}</b>!" if cleaned else "¡Hola!"
    return (
        f"{greeting} 👋\n\n"
        "Bienvenido al bot de la estación meteorológica <b>Ecowitt WS90</b>.\n"
        "Aquí puedes consultar el tiempo en directo, los récords históricos y "
        "configurar tus alertas o avisos diarios.\n\n"
        "<b>Comandos rápidos:</b>\n"
        "• /tiempo — Lectura actual\n"
        "• /hoy — Resumen del día\n"
        "• /records — Récords históricos\n"
        "• /alertas — Alertas por umbral\n"
        "• /avisos — Resúmenes diarios programados\n"
        "• /menu — Menú principal"
    )


def format_current_weather(reading: WeatherResponse | None, tz_name: str) -> str:
    """Format the latest weather reading in Spanish HTML."""
    if reading is None:
        return (
            "⚠️ <b>Sin datos disponibles</b>\n"
            "Todavía no hay lecturas registradas de la estación."
        )

    local_dt = _to_local_dt(reading.time, tz_name)
    timestamp_str = local_dt.strftime("%d/%m/%Y %H:%M")

    lines = [
        "🌤️ <b>Tiempo actual — Ecowitt WS90</b>",
        f"🕒 <i>Actualizado: {timestamp_str}</i>",
        "",
        f"🌡️ Temperatura: <b>{_format_value(reading.temperature, '°C', 1)}</b>",
        f"💧 Humedad: <b>{_format_value(reading.humidity, '%', 0)}</b>",
        f"🔵 Presión: <b>{_format_value(reading.pressure, 'hPa', 1)}</b>",
        f"💨 Viento: <b>{_format_value(reading.wind_speed, 'km/h', 1)}</b> "
        f"({_format_wind_direction(reading.wind_direction)})",
        f"🌬️ Racha máx.: <b>{_format_value(reading.wind_gust, 'km/h', 1)}</b>",
        f"🌧️ Lluvia: <b>{_format_value(reading.rain, 'mm', 1)}</b>",
        f"☀️ Índice UV: <b>{_format_value(reading.uv_index, '', 1)}</b>",
        f"💡 Luminosidad: <b>{_format_value(reading.illuminance, 'lx', 0)}</b>",
    ]
    return "\n".join(lines)


def format_today_summary(summary: dict[str, Any], tz_name: str) -> str:
    """Format today's weather summary combining current reading and daily records."""
    reading: WeatherResponse | None = summary.get("current")
    daily: WeatherPeriodRecordsResponse = summary["daily"]
    safe_key = html.escape(daily.period_key)

    lines = [f"📊 <b>Resumen de hoy ({safe_key})</b>"]
    if reading is not None:
        local_time = _to_local_dt(reading.time, tz_name).strftime("%H:%M")
        lines.extend(
            [
                "",
                f"<b>Lectura actual ({local_time}):</b>",
                f"• 🌡️ {_format_value(reading.temperature, '°C', 1)} · "
                f"💧 {_format_value(reading.humidity, '%', 0)} · "
                f"💨 {_format_value(reading.wind_speed, 'km/h', 1)}",
            ]
        )
    else:
        lines.extend(["", "<i>Sin lectura actual reciente.</i>"])

    record_lines = _format_record_lines(daily.records, tz_name, include_date=False)
    lines.append("")
    if record_lines:
        lines.append("<b>Extremos y acumulados del día:</b>")
        lines.extend(record_lines)
    else:
        lines.append("<i>Todavía no hay récords registrados para hoy.</i>")

    return "\n".join(lines)


def format_records(period_resp: WeatherPeriodRecordsResponse, tz_name: str) -> str:
    """Format historical weather records for the given period."""
    period_title = PERIOD_LABELS.get(period_resp.period_type, period_resp.period_type)
    safe_key = html.escape(period_resp.period_key)
    include_date = period_resp.period_type != "daily"

    lines = [f"🏆 <b>Récords — {html.escape(period_title)} ({safe_key})</b>", ""]
    record_lines = _format_record_lines(
        period_resp.records,
        tz_name,
        include_date=include_date,
    )
    if record_lines:
        lines.extend(record_lines)
    else:
        lines.append("<i>No hay récords registrados para este periodo.</i>")
    return "\n".join(lines)


def records_period_keyboard(active_period: str) -> dict[str, Any]:
    """Build inline keyboard to switch between record time horizons."""
    buttons = []
    for period_key, label in PERIOD_LABELS.items():
        prefix = "✅ " if period_key == active_period else ""
        buttons.append(_btn(f"{prefix}{label}", f"rec:{period_key}"))

    return {
        "inline_keyboard": [
            buttons[:3],
            buttons[3:],
            [_btn("⬅️ Menú principal", "menu:main")],
        ]
    }


def format_alerts_list(alerts: list[Any]) -> str:
    """Format the user's configured threshold alerts in Spanish HTML."""
    if not alerts:
        return (
            "🔔 <b>Mis alertas</b>\n\n"
            "No tienes ninguna alerta configurada.\n"
            "Pulsa <b>➕ Nueva alerta</b> para recibir un aviso cuando una variable "
            "supere o baje de un umbral."
        )

    lines = ["🔔 <b>Mis alertas configuradas</b>", ""]
    for idx, alert in enumerate(alerts, start=1):
        status = "🟢 Activa" if alert.enabled else "⏸️ Pausada"
        metric_name = METRIC_LABELS.get(alert.metric, html.escape(str(alert.metric)))
        unit = METRIC_UNITS.get(alert.metric, "")
        op_symbol = OPERATOR_LABELS.get(alert.operator, html.escape(str(alert.operator)))
        threshold_str = _format_value(alert.threshold, unit, 1)
        lines.append(
            f"<b>#{idx}</b> · {status}\n"
            f"    {metric_name} {op_symbol} <b>{threshold_str}</b>"
        )
    return "\n".join(lines)


def alerts_list_keyboard(alerts: list[Any]) -> dict[str, Any]:
    """Build inline keyboard with toggle/delete actions for each alert."""
    rows: list[list[dict[str, str]]] = []
    for idx, alert in enumerate(alerts, start=1):
        toggle_label = f"⏸️ Pausar #{idx}" if alert.enabled else f"▶️ Activar #{idx}"
        rows.append(
            [
                _btn(toggle_label, f"al:tog:{alert.id}"),
                _btn(f"🗑️ Eliminar #{idx}", f"al:del:{alert.id}"),
            ]
        )
    rows.append([_btn("➕ Nueva alerta", "al:new")])
    rows.append([_btn("⬅️ Menú principal", "menu:main")])
    return {"inline_keyboard": rows}


def alert_metric_keyboard() -> dict[str, Any]:
    """Build inline keyboard to choose an alert metric."""
    metric_rows = [
        [_btn(f"{METRIC_EMOJIS[key]} {label}", f"al:m:{key}")]
        for key, label in METRIC_LABELS.items()
    ]
    metric_rows.append([_btn("❌ Cancelar", "al:list")])
    return {"inline_keyboard": metric_rows}


def alert_operator_keyboard(metric: str) -> dict[str, Any]:
    """Build inline keyboard to choose gte or lte operator for an alert metric."""
    return {
        "inline_keyboard": [
            [_btn(OPERATOR_BUTTON_LABELS["gte"], f"al:op:{metric}:gte")],
            [_btn(OPERATOR_BUTTON_LABELS["lte"], f"al:op:{metric}:lte")],
            [_btn("⬅️ Cambiar variable", "al:new"), _btn("❌ Cancelar", "al:list")],
        ]
    }


def alert_presets_keyboard(metric: str, operator: str) -> dict[str, Any]:
    """Build inline keyboard with preset threshold values plus custom input."""
    presets = ALERT_PRESETS.get((metric, operator), ())
    unit = METRIC_UNITS.get(metric, "")
    preset_buttons = [
        _btn(f"{val} {unit}".strip(), f"al:set:{metric}:{operator}:{val}")
        for val in presets
    ]
    rows: list[list[dict[str, str]]] = []
    if preset_buttons:
        rows.append(preset_buttons[:2])
        if len(preset_buttons) > 2:
            rows.append(preset_buttons[2:])
    rows.append([_btn("✏️ Valor personalizado", f"al:cust:{metric}:{operator}")])
    rows.append([_btn("❌ Cancelar", "al:list")])
    return {"inline_keyboard": rows}


def format_schedules_list(schedules: list[Any]) -> str:
    """Format the user's scheduled daily reports in Spanish HTML."""
    if not schedules:
        return (
            "⏰ <b>Avisos diarios</b>\n\n"
            "No tienes ningún aviso diario programado.\n"
            "Pulsa <b>➕ Nuevo aviso</b> para recibir un resumen meteorológico automático "
            "a la hora que elijas."
        )

    lines = ["⏰ <b>Mis avisos diarios</b>", ""]
    for idx, sched in enumerate(schedules, start=1):
        status = "🟢 Activo" if sched.enabled else "⏸️ Pausado"
        time_str = _format_notify_time(sched.notify_time)
        days_label = DAYS_MODE_LABELS.get(
            sched.days_mode, html.escape(str(sched.days_mode))
        )
        lines.append(f"<b>#{idx}</b> · {status} · <b>{time_str}</b> ({days_label})")
    return "\n".join(lines)


def schedules_list_keyboard(schedules: list[Any]) -> dict[str, Any]:
    """Build inline keyboard with toggle/delete actions for each schedule."""
    rows: list[list[dict[str, str]]] = []
    for idx, sched in enumerate(schedules, start=1):
        toggle_label = f"⏸️ Pausar #{idx}" if sched.enabled else f"▶️ Activar #{idx}"
        rows.append(
            [
                _btn(toggle_label, f"sc:tog:{sched.id}"),
                _btn(f"🗑️ Eliminar #{idx}", f"sc:del:{sched.id}"),
            ]
        )
    rows.append([_btn("➕ Nuevo aviso", "sc:new")])
    rows.append([_btn("⬅️ Menú principal", "menu:main")])
    return {"inline_keyboard": rows}


def schedule_hour_keyboard() -> dict[str, Any]:
    """Build inline keyboard with a grid of common hours and custom time option."""
    rows: list[list[dict[str, str]]] = []
    for i in range(0, len(SCHEDULE_HOURS), 4):
        chunk = SCHEDULE_HOURS[i:i + 4]
        rows.append([_btn(f"{hour:02d}:00", f"sc:h:{hour}") for hour in chunk])
    rows.append([_btn("✏️ Hora personalizada (HH:MM)", "sc:cust")])
    rows.append([_btn("❌ Cancelar", "sc:list")])
    return {"inline_keyboard": rows}


def schedule_minute_keyboard(hour: int) -> dict[str, Any]:
    """Build inline keyboard to choose 15-minute intervals for the selected hour."""
    minute_buttons = [
        _btn(f"{hour:02d}:{minute:02d}", f"sc:m:{hour}:{minute}")
        for minute in SCHEDULE_MINUTES
    ]
    return {
        "inline_keyboard": [
            minute_buttons,
            [_btn("⬅️ Cambiar hora", "sc:new"), _btn("❌ Cancelar", "sc:list")],
        ]
    }


def schedule_days_keyboard(hour: int, minute: int) -> dict[str, Any]:
    """Build inline keyboard to choose recurrence mode for a scheduled report."""
    rows = [
        [_btn(label, f"sc:d:{hour}:{minute}:{mode}")]
        for mode, label in DAYS_MODE_LABELS.items()
    ]
    rows.append([_btn("❌ Cancelar", "sc:list")])
    return {"inline_keyboard": rows}


def format_alert_notification(
    metric: str,
    operator: str,
    threshold: float,
    current_value: float,
    recorded_at: datetime,
    tz_name: str,
) -> str:
    """Format a triggered threshold alert notification in Spanish HTML."""
    emoji = METRIC_EMOJIS.get(metric, "🔔")
    metric_name = METRIC_LABELS.get(metric, html.escape(metric))
    unit = METRIC_UNITS.get(metric, "")
    op_symbol = OPERATOR_LABELS.get(operator, html.escape(operator))
    local_ts = _to_local_dt(recorded_at, tz_name).strftime("%d/%m/%Y %H:%M")

    return (
        f"🚨 <b>Alerta meteorológica activada</b>\n\n"
        f"{emoji} <b>{metric_name}</b>: <b>{_format_value(current_value, unit, 1)}</b>\n"
        f"📏 Condición: {metric_name} {op_symbol} <b>{_format_value(threshold, unit, 1)}</b>\n"
        f"🕒 Hora de lectura: <i>{local_ts}</i>"
    )


def format_scheduled_report(
    reading: WeatherResponse | None,
    summary: dict[str, Any],
    tz_name: str,
) -> str:
    """Format a scheduled daily weather report combining reading and today's summary."""
    report_summary = {
        "current": reading if reading is not None else summary.get("current"),
        "daily": summary["daily"],
    }
    body = format_today_summary(report_summary, tz_name)
    return f"⏰ <b>Aviso meteorológico programado</b>\n\n{body}"
